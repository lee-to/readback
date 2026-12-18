#!/usr/bin/env python3
"""Run with python3 tests/layered_review.py /path/to/readback. Uses a temporary repo and a fake Codex."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import uuid
import time

CHECK_SCRIPT = "print('fixture check')"

def assert_strict_schema(schema):
    if not isinstance(schema, dict):
        return
    if schema.get("type") == "object" or "properties" in schema:
        assert schema.get("additionalProperties") is False, schema
        assert set(schema["required"]) == set(schema["properties"]), schema
    for key in ("properties", "$defs"):
        for child in schema.get(key, {}).values():
            assert_strict_schema(child)
    assert_strict_schema(schema.get("items"))
    for key in ("allOf", "anyOf", "oneOf"):
        for child in schema.get(key, []):
            assert_strict_schema(child)


def turn(params, original_prompt):
    schema = params["outputSchema"]
    assert_strict_schema(schema)
    fields = schema["properties"]
    current_prompt = params["input"][0]["text"]
    retry = current_prompt.startswith("Предыдущий ответ не прошёл проверку.")
    stage = next((name for field, name in (("items", "intent"), ("requirements", "map"), ("risks", "critique")) if field in fields), None)
    if stage and (trace := os.environ.get("READBACK_TEST_STAGE_TRACE")):
        with open(trace, "a") as log:
            print(json.dumps({"stage":stage, "retry":retry, "thread":params["threadId"]}), file=log)
    if retry:
        assert "Верни полный исправленный ответ" in current_prompt
    if "tool_index" in fields:
        assert "null" in fields["tool_index"]["type"]
        ctx = json.loads(params["input"][0]["text"].rsplit("\n\n", 1)[1])
        assert "попроси уточнить, какой открыть" in current_prompt
        assert all(tool["name"] not in ("delete_issue", "get_private_document") for tool in ctx["tools"])
        instruction = ctx["instruction"]
        candidates = [i for i, tool in enumerate(ctx["tools"]) if tool["name"] == "get_issue"]
        if ctx["results"]:
            item = ctx["results"][0]
            result = item["result"]
            if result.get("isError"):
                assert ctx["tools"][item["tool_index"]]["server"] == "fixture-tasks"
                return {"tool_index":None, "arguments":"", "brief":"", "error":"Нет доступа к задаче DEMO-1."}
            if "content" in result:
                assert ctx["tools"][item["tool_index"]]["name"] == "outline"
                brief = result["content"][0]["text"]
            else:
                brief = result["structuredContent"]["description"]
            return {"tool_index":None, "arguments":"", "brief":brief, "error":""}
        if "notes.example.invalid" in instruction:
            index = next(i for i, tool in enumerate(ctx["tools"]) if tool["name"] == "outline")
            return {"tool_index":index, "arguments":json.dumps({"url":"https://notes.example.invalid/doc/123"}), "brief":"", "error":""}
        if len(candidates) > 1 and "fixture-tasks" not in instruction:
            return {"tool_index":None, "arguments":"", "brief":"", "error":"Уточните источник для задачи DEMO-42."}
        index = next(i for i in candidates if ctx["tools"][i]["server"] == "fixture-tasks")
        key = "DEMO-1" if "DEMO-1" in instruction else "DEMO-42"
        return {"tool_index":index, "arguments":json.dumps({"key":key}), "brief":"", "error":""}
    if "reasoning" in fields:
        ctx = json.loads(params["input"][0]["text"].rsplit("\n\n", 1)[1])
        assert ctx["subject"] and ctx["snapshot"]
        if ctx["argument"] == "Counterargument" and not ctx["discussion"]:
            raise AssertionError("Missing discussion history")
        verdict = {"Agreed orally": "withdraw", "Counterargument":"keep", "Unverified":"withdraw"}.get(ctx["argument"], "fixed")
        return {"verdict":verdict,"reasoning":"Evidence at the checked snapshot.",
                "anchors":[{"path":"promo.txt","line":999 if ctx["argument"]=="Unverified" else 1}]}
    if "verdict" in fields:
        return {"verdict": "reasonable", "comment": "Checked."}
    cwd = Path(params["cwd"])
    ctx = json.loads(original_prompt.rsplit("\n\n", 1)[1])
    anchor = {"path": "promo.txt", "line": 1}
    question = {"block": "R1", "text": "Allow a cancelled order to reuse the code?"}
    if "items" in fields:
        if "questions" not in fields:
            return {"items": [{"id": "R1", "title": "Rule", "quote": ctx["task"], "criterion": "How it works"}]}
        gate = os.environ.get("READBACK_TEST_GATE")
        if gate:
            for _ in range(300):
                if not Path(gate).exists():
                    break
                time.sleep(.1)
        assert not (cwd / "promo.txt").exists() and "map" not in ctx and "snapshot" not in ctx
        behavior = os.environ.get("READBACK_TEST_INTENT")
        if retry:
            assert "Цитата требования №1" in current_prompt
        quote = "Invented quote" if behavior == "always-invalid" or (behavior == "retry" and not retry) else "One use"
        return {"items": [{"id": "R1", "title": "One use", "quote": quote, "criterion": "Reject a repeat"}],
                "questions": [] if ctx["engineer_answers"] else [question]}
    assert (cwd / "promo.txt").is_file() and ctx["base"] and ctx["snapshot"]
    if "scope_reason" in fields:
        assert ctx["finding"]["text"] and ctx["snapshot"] and "original_block" in ctx
        return {"scope":"within", "scope_reason":"The rule requires one use.", "cost":"proportionate",
                "cost_reason":"Guarding one write is sufficient.", "next_step":"Enforce the existing rule."}
    if ctx["previous_snapshot"] and "summary" not in fields:
        [answer] = ctx["engineer_answers"]
        assert answer["id"] and answer["revision"] >= 1
        assert (answer["block"], answer["question"], answer["answer"]) == ("R1", question["text"], "Allow after cancellation")
    if "requirements" in fields:
        assert params["outputSchema"]["$defs"]["Requirement"]["properties"]["id"]["enum"] == ["R1"]
        assert "saved_notes" not in ctx and "map" not in ctx
        if retry:
            assert 'Повторяющийся ID "R1"' in current_prompt
        decision_id = "R1" if os.environ.get("READBACK_TEST_REPAIR") and not retry else "D1"
        mapped = {"requirements": [{"dependencies": [], "block":{"id": "R1", "text": "One use", "status": "implemented", "implementation": "Checks the journal", "anchors": [anchor], "source_explanations": ["The journal records the first use."]}}],
                "decisions": [{"dependencies":[{"from": "Checkout", "relation": "reads", "to": "Journal", "anchors": [anchor]}], "block":{"id": decision_id, "requirement": "R1", "title": "Journal", "reason": "Audit",
                               "reason_origin": "documented", "reason_anchors": [{"path": "missing", "line": 6}],
                               "related_requirements": [], "tradeoff": "One write", "anchors": [anchor]}}],
                "steps": []}
        if "summary" in fields:
            assert "status" not in schema["$defs"]["Requirement"]["properties"]
            del mapped["requirements"][0]["block"]["status"]
            mapped["summary"] = "Checkout checks the journal before using the code."
            mapped["steps"] = [
                {"dependencies": [], "block": {
                    "id":"S1", "requirement":"R1", "title":"Read journal",
                    "effect":"Check prior use", "next":[{"to":"S2", "label":"Unused"}], "anchors":[anchor],
                }},
                {"dependencies": [], "block": {
                    "id":"S2", "requirement":"R1", "title":"Record first use",
                    "effect":"Update journal", "next":[], "anchors":[anchor],
                }},
            ]
        return mapped
    assert set(params["outputSchema"]["$defs"]["Risk"]["properties"]["block"]["enum"]) == {"R1", "D1"}
    assert "risks" in fields and ctx["map"]["decisions"][0]["id"] == "D1"
    assert "quality" in fields and all(term in original_prompt for term in ("DRY", "YAGNI", "KISS", "Scope"))
    if retry:
        expected = 'Повторяющийся ID "D1"' if os.environ.get("READBACK_TEST_REPAIR") else "Риск №1"
        assert expected in current_prompt
    quality = {"findings":[{"category":"dry","block":"D1","observation":"Один адрес не доказывает повтор",
                            "consequence":"Требуется второе место", "anchors":[anchor,anchor]}],
               "limits":[{"category":"kiss","reason":"Неизвестен контракт клиента"}]}
    if ctx["previous_snapshot"]:
        quality["findings"].append({"category":"scope","block":"","observation":"Добавлено новое ограничение",
                                    "consequence":"Меняется поведение для существующих пользователей", "anchors":[anchor]})
    return {"summary": "Review", "acceptance_limit": "", "quality":quality,
            "questions": [] if ctx["engineer_answers"] else [question],
            "carried_answers": [{"id": answer["id"], "block": "R1"} for answer in ctx["engineer_answers"]],
            "risks": [{"kind":"risk", "block": "BAD" if (cwd / "fail").exists() else "D1", "condition": "Concurrent orders",
                       "consequence": "Duplicate use", "anchors": [anchor]}],
            "scenarios": [{"id": "D1" if os.environ.get("READBACK_TEST_REPAIR") and not retry else "T1", "requirement": "R1", "title": "Repeat", "given": "Used code", "when": "Retry",
                           "then": "Rejected", "gap": "Parallel orders", "decisions": ["D1"], "anchors": [anchor]}],
            "rechecks": [{"note": n["note"], "status": "fixed", "explanation": "Guard added", "anchors": [anchor]}
                         for n in ctx["saved_notes"]]}


def server():
    original_prompt = None
    def emit(data):
        print(json.dumps(data), flush=True)
    for line in sys.stdin:
        msg = json.loads(line)
        if "id" not in msg:
            continue
        method, params = msg["method"], msg.get("params", {})
        result = {}
        if method == "command/exec":
            if params["command"][0] != "git":
                assert params["command"] == ["python3", "-B", "-c", CHECK_SCRIPT]
                assert (Path(params["cwd"]) / "promo.txt").is_file()
                assert params["sandboxPolicy"] == {"type": os.environ["READBACK_TEST_CHECK_POLICY"]}
            env = {**os.environ, **params.get("env", {})}
            proc = subprocess.run(params["command"], cwd=params["cwd"], env={k:v for k,v in env.items() if v is not None},
                                  capture_output=True, text=True)
            result = {"exitCode": proc.returncode, "stdout": proc.stdout, "stderr": proc.stderr}
        elif method == "model/list":
            result = {"data":[{"model":"fixture-model","displayName":"Fixture","isDefault":True,
                       "defaultReasoningEffort":"medium","supportedReasoningEfforts":[{"reasoningEffort":e} for e in ("medium","high")]}],
                      "nextCursor":None}
        elif method == "mcpServerStatus/list":
            assert experimental_api and params["threadId"]
            result = {"data": [
                {"name":"fixture-tasks", "tools":{"get_issue":{"name":"get_issue"},
                 "delete_issue":{"annotations":{"readOnlyHint":True}}}},
                {"name":"fixture-notes", "tools":{"outline":{"annotations":{"readOnlyHint":True}},
                 "get_private_document":{"annotations":{"readOnlyHint":False}}}},
            ]}
            if os.environ.get("READBACK_TEST_MULTIPLE_SOURCES"):
                result["data"].append({"name":"archive-tasks", "tools":{"get_issue":{"name":"get_issue"}}})
        elif method == "mcpServer/tool/call":
            assert experimental_api
            if params["tool"] == "outline":
                assert params["server"] == "fixture-notes"
                assert params["arguments"] == {"url":"https://notes.example.invalid/doc/123"}
                result = {"content":[{"type":"text", "text":"One use per customer."}]}
            else:
                assert params["tool"] == "get_issue" and params["server"] == "fixture-tasks"
                assert params["arguments"] in ({"key":"DEMO-1"}, {"key":"DEMO-42"})
                if params["arguments"]["key"] == "DEMO-1":
                    result = {"isError":True, "content":[{"type":"text", "text":"Access denied"}]}
                else:
                    result = {"structuredContent":{"description":"One use per customer."}}
        elif method == "thread/start" and experimental_api:
            assert params["sandbox"] == "read-only" and params["approvalPolicy"] == "never"
            assert params["ephemeral"] is True
            result = {"thread": {"id": str(uuid.uuid4())}}
        elif method == "thread/start":
            assert params["sandbox"] == "read-only" and params["ephemeral"] is True
            instructions = params["developerInstructions"]
            assert "Начинай с сути" in instructions and "существенные оговорки" in instructions
            if params["config"].get("features.shell_tool") is False:
                assert "Do not read files" in instructions
            else:
                assert "supplied Git snapshot" in instructions
                assert "явное уточнение инженера" in instructions
                assert "попутные исправления" in instructions
            selected = params.get("model", "fixture-model")
            effort = params["config"].get("model_reasoning_effort", "medium")
            assert selected == "fixture-model" and effort in ("medium", "high")
            result = {"thread": {"id": str(uuid.uuid4())}, "model":selected, "reasoningEffort":effort}
        elif method == "turn/start":
            assert not experimental_api
            assert params.get("model") == selected and params.get("effort") == effort
            assert params["sandboxPolicy"] == {"type": "readOnly"}
            result = {"turn": {"id": "turn"}}
        else:
            assert method == "initialize", method
            experimental_api = params.get("capabilities", {}).get("experimentalApi", False)
        emit({"id": msg["id"], "result": result})
        if method == "turn/start":
            prompt = params["input"][0]["text"]
            if not prompt.startswith("Предыдущий ответ не прошёл проверку."):
                original_prompt = prompt
            assert original_prompt is not None
            output = turn(params, original_prompt)
            if "risks" in params["outputSchema"]["properties"] and os.environ.get("READBACK_TEST_FORBIDDEN"):
                emit({"method":"turn/completed","params":{"turn":{"id":"turn","status":"failed",
                      "error":{"message":"unexpected status 403 Forbidden: <html>denied</html>"}}}})
                continue
            emit({"method":"item/completed","params":{"turnId":"turn","item":{"type":"agentMessage","text":json.dumps(output)}}})
            emit({"method":"turn/completed","params":{"turn":{"id":"turn","status":"completed"}}})


def smoke(executable):
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        repo = root / "shop"
        repo.mkdir()
        env = {**os.environ, "READBACK_DATA_DIR": str(root/"data"), "READBACK_CODEX": str(Path(__file__).resolve())}
        def git(*args):
            subprocess.run(["git", *args], cwd=repo, check=True, capture_output=True)
        def call(command, **args):
            raw = subprocess.check_output([executable, "--bb-bridge"], env=env, input=json.dumps({"command":command,"args":args}), text=True)
            return json.loads(raw)
        git("init","-qb","main")
        (repo / "promo.txt").write_text("rule\n")
        git("add",".")
        git("-c","user.email=test@example.invalid","-c","user.name=Readback test","commit","-qm","base")
        project = call("add_project",path=str(repo))["data"]
        remote = root / "orders.git"
        git("clone", "--bare", ".", str(remote))
        topic = "feature/DEMO-23"
        git("--git-dir=" + str(remote), "branch", topic, "main")
        git("remote", "add", "origin", str(remote))
        tracking = "refs/remotes/origin/" + topic
        cached = call("project_branches", project=project)["data"]
        assert cached["current"] == "refs/heads/main" and tracking not in cached["refs"]
        updated = call("project_branches", project=project, refresh=True)["data"]
        assert tracking in updated["refs"] and updated["current"] == cached["current"] and not updated.get("warning")
        git("remote", "set-url", "origin", str(root / "offline"))
        offline = call("project_branches", project=project, refresh=True)["data"]
        assert offline["warning"] and tracking in offline["refs"] and offline["current"] == cached["current"]
        profile = {"model":"fixture-model","effort":"high"}
        assert call("review_models", project=project)["data"][0]["model"] == profile["model"]
        assert not call("create_review",input={"project":project,"task":"One use","checkCommand":"","mode":"local",
                        "profile":dict(profile, effort="unsupported")})["ok"]
        rid = call("create_review",input={"project":project,"profile":profile,"task":"One use","checkCommand":f'python3 -B -c "{CHECK_SCRIPT}"',"sourceBranch":"refs/heads/main",
                                          "targetBranch":None,"mode":"local"})["data"]["id"]
        def run():
            return call("run_review",id=rid)["data"]
        gate = root / "hold-intent"
        gate.touch()
        env["READBACK_TEST_GATE"] = str(gate)
        def start(rid):
            process = subprocess.Popen([executable, "--bb-bridge"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env, text=True)
            process.stdin.write(json.dumps({"command":"run_review","args":{"id":rid}}))
            process.stdin.close()
            return process
        def wait_for_phase(review_id):
            for _ in range(150):
                runs = call("desktop")["data"]["activity"]
                if "1/3" in runs.get(review_id, {}).get("message", ""):
                    return
                time.sleep(.1)
            raise AssertionError(runs)
        one = start(rid)
        try:
            wait_for_phase(rid)
            assert not call("run_review", id=rid)["ok"]
            another = call("create_review",input={"project":project,"task":"One use","checkCommand":"",
                          "sourceBranch":"refs/heads/main","targetBranch":None,"mode":"local"})["data"]["id"]
            two = start(another)
            try:
                wait_for_phase(another)
                assert set(call("review_activity",watching=[])["data"]["active"]) == {rid, another}
            finally:
                gate.unlink(missing_ok=True)
            assert json.loads(two.stdout.readline())["ok"] and two.wait(timeout=90) == 0
        finally:
            gate.unlink(missing_ok=True)
        first = json.loads(one.stdout.read())["data"]
        assert one.wait(timeout=90) == 0
        recovered = call("review_activity",watching=[rid,another])["data"]
        assert not recovered["active"] and {r["id"] for r in recovered["finished"]} == {rid,another}
        assert not first["error"], first["error"]
        v1 = first["revisions"][0]
        assert not v1["layers"]["quality"]["findings"]
        assert {limit["category"] for limit in v1["layers"]["quality"]["limits"]} == {"dry","kiss"}
        assert first["profile"] == v1["profile"] == profile
        other = next(r for r in recovered["finished"] if r["id"] == another)
        assert other["revisions"][0]["profile"] == {"model":"fixture-model","effort":"medium"}
        assert v1["report"]["requirements"][0]["source_explanations"] == ["The journal records the first use."]
        assert v1["layers"]["risks"][0]["kind"] == "risk" and v1["report"]["requirements"][0]["status"] == "implemented"
        assert len(set(v1["layers"]["threads"])) == 3
        assert v1["report"]["decisions"][0]["reason_origin"] == "inferred"
        assert v1["layers"]["dependencies"][0]["to"] == "Journal" and v1["layers"]["risks"][0]["block"] == "D1"
        params = {"id":rid,"revision":v1["id"]}
        for action, policy in (("check", "readOnly"), ("checkLocal", "dangerFullAccess")):
            env["READBACK_TEST_CHECK_POLICY"] = policy
            checked = call("review_action", **params, action=action)["data"]
            result = checked["revisions"][0]["check"]
            assert not checked["error"] and result["exit_code"] == 0, checked["error"]
            assert result["stdout"].strip() == "fixture check" and result["local"] == (action == "checkLocal")
        del env["READBACK_TEST_CHECK_POLICY"]
        assert len(call("prepare_findings", **params)["data"]["feedback"]) == 2
        for _ in range(200):
            jobs = call("overhead", **params, ensure=False)["data"]
            assessed = [n for n in jobs if n["assessment"]]
            if len(assessed) == 2:
                break
            time.sleep(.1)
        assert len(assessed) == 2 and len({n["thread"] for n in assessed}) == 2, jobs
        assert call("decide_finding", **params, index=0, decision="accepted", comment="Bound the fix")["ok"]
        assert call("decide_finding", **params, index=1, decision="accepted", comment="Second")["ok"]
        one, both = {"0":"Bound the fix"}, {"0":"Bound the fix","1":"Second"}
        assert call("check_selection", **params, single=True, selected=one)["ok"]
        assert call("check_selection", **params, selected=both)["ok"]
        assert not call("check_selection", **params, selected=one)["ok"]
        for invalid in [both, {}, {"0":"Stale comment"}]:
            assert not call("check_selection", **params, single=True, selected=invalid)["ok"]
        assert call("decide_finding", **params, index=1, decision="rejected", comment="Later")["ok"]
        assert call("check_selection", **params, selected={"0":"Bound the fix"})["ok"]
        assert not call("check_selection", **params, single=True, selected={"1":"Later"})["ok"]
        assert not call("check_selection", **params, selected={"1":"Later"})["ok"]
        assert not call("check_selection", **params, selected={"0":"Stale instruction"})["ok"]
        assert not call("decide_finding", **params, index=99, decision="accepted")["ok"]
        def focused(key, message="", recheck=False):
            result = call("focus_review", **params,target=key,message=message,recheck=recheck)
            assert result["ok"], result
            assert len(result["data"]["revisions"]) == 1
            return result["data"]["revisions"][0]
        invalid = focused("note/0","Unverified")
        assert invalid["focus"]["note/0"][-1]["verdict"]=="unknown" and invalid["decisions"]["0"]["status"]=="accepted"
        dismissed = focused("note/0","Agreed orally")
        assert dismissed["decisions"]["0"]["agent"] and not call("check_selection", **params, single=True, selected=one)["ok"]
        reopened = focused("note/0","Counterargument")
        assert reopened["focus"]["note/0"][-1]["verdict"]=="keep" and "0" not in reopened["decisions"]
        assert call("decide_finding", **params, index=0, decision="accepted", comment="Bound the fix")["ok"]
        assert focused("decision/D1","Agreed orally")["focus"]["decision/D1"][-1]["verdict"]=="withdraw"
        assert not call("focus_review", **params,target="decision/D1",message="",recheck=True)["ok"]
        assert not call("focus_review", **params,target="note/99",message="x")["ok"]
        assert focused("note/0",recheck=True)["focus"]["note/0"][-1]["verdict"]=="unknown"
        (repo / "promo.txt").write_text("guarded rule\n")
        targeted = focused("note/0",recheck=True)
        assert targeted["focus"]["note/0"][-1]["verdict"]=="fixed" and targeted["tree"]==v1["tree"]
        assert "note/1" not in targeted["focus"] and not call("check_selection", **params, single=True, selected=one)["ok"]
        assert targeted["focus"]["note/0"][-1]["sources"][0]["verified"]
        (repo / "promo.txt").write_text("rule\n")
        assert not call("answer_question",id=rid,revision=v1["id"],question=99,answer="bad")["ok"]
        answered = call("answer_question",id=rid,revision=v1["id"],question=0,answer="Allow after cancellation")["data"]["revisions"][0]
        call("save_feedback",id=rid,feedback={"revision":v1["id"],"block":"D1","text":"Check parallel orders"})
        env["READBACK_TEST_INTENT"] = "always-invalid"
        failed_intent = run()
        assert "после повторной попытки" in failed_intent["error"] and "Цитата требования №1" in failed_intent["error"]
        assert failed_intent["revisions"] == [answered]
        assert rid not in call("review_activity", watching=[rid])["data"]["active"]
        del env["READBACK_TEST_INTENT"]
        (repo / "fail").touch()
        failure = run()
        assert "после повторной попытки" in failure["error"] and failure["revisions"] == [answered]
        (repo / "fail").unlink()
        (repo / "promo.txt").write_text("guard\n")
        stale_check = call("review_action", **params, action="check")["data"]
        assert stale_check["error"] == "Исходный код изменился. Запустите повторное ревью.", stale_check["error"]
        env["READBACK_TEST_INTENT"] = "retry"
        env["READBACK_TEST_REPAIR"] = "1"
        stage_trace = root / "stage-trace"
        env["READBACK_TEST_STAGE_TRACE"] = str(stage_trace)
        def attempts():
            return [json.loads(line) for line in stage_trace.read_text().splitlines()]
        second = run()
        del env["READBACK_TEST_INTENT"]
        del env["READBACK_TEST_REPAIR"]
        assert not second["error"], second["error"]
        history = attempts()
        assert [(a["stage"], a["retry"]) for a in history] == [(stage, retry) for stage in ("intent", "map", "critique") for retry in (False, True)], history
        assert all(history[i]["thread"] == history[i + 1]["thread"] for i in range(0, 6, 2)), history
        original, v2 = second["revisions"]
        assert [f["category"] for f in v2["layers"]["quality"]["findings"]] == ["scope"]
        for _ in range(2):
            updated = call("prepare_findings", id=rid, revision=v2["id"])["data"]
            scope = [f for f in updated["feedback"] if f["text"].startswith("Границы ТЗ ·")]
            assert len(scope) == 1 and scope[0]["anchors"] == [{"path":"promo.txt","line":1}]
        assert original["profile"] == v2["profile"] == profile
        assert original["decisions"]["0"] == {"status":"accepted","comment":"Bound the fix"}
        assert not v2["decisions"] and {r["note"] for r in v2["report"]["rechecks"]} == {1, 3}
        assert not call("decide_finding", **params, index=0, decision="rejected")["ok"]
        assert original == answered and v2["layers"]["answers"] == {"0":"Allow after cancellation"}
        assert not set(v1["layers"]["threads"]) & set(v2["layers"]["threads"])
        assert v2["report"]["rechecks"][0]["status"] == "fixed" and v2["changes_since_previous"] == ["promo.txt"]
        assert not call("answer_question",id=rid,revision=v1["id"],question=0,answer="late")["ok"]
        fresh = call("create_review", input={"project":project,"task":"One use","checkCommand":"","mode":"local",
                      "sourceBranch":"refs/heads/main","targetBranch":None})["data"]
        stage_trace.unlink()
        env["READBACK_TEST_FORBIDDEN"] = "1"
        blocked = call("run_review", id=fresh["id"])["data"]
        assert "HTTP 403" in blocked["error"] and "<html>" not in blocked["error"] and not blocked["revisions"]
        assert [(a["stage"], a["retry"]) for a in attempts()] == [("intent",False),("map",False),("critique",False)]
        previous_attempts = attempts()
        del env["READBACK_TEST_FORBIDDEN"]
        stage_trace.unlink()
        resumed = call("run_review", id=fresh["id"])["data"]
        assert not resumed["error"] and len(resumed["revisions"]) == 1, resumed["error"]
        assert [(a["stage"], a["retry"]) for a in attempts()] == [("critique",False)], attempts()
        assert resumed["revisions"][0]["layers"]["threads"][:2] == [a["thread"] for a in previous_attempts[:2]]
        changed = call("create_review", input={"project":project,"task":"One use","checkCommand":"","mode":"local",
                        "sourceBranch":"refs/heads/main","targetBranch":None})["data"]
        env["READBACK_TEST_FORBIDDEN"] = "1"
        assert "HTTP 403" in call("run_review", id=changed["id"])["data"]["error"]
        del env["READBACK_TEST_FORBIDDEN"]
        (repo / "promo.txt").write_text("new snapshot\n")
        stage_trace.unlink()
        assert not call("run_review", id=changed["id"])["data"]["error"]
        assert [a["stage"] for a in attempts()] == ["intent", "map", "critique"], attempts()
        assert changed["review_mode"] == "full"

        immersion = call("create_review", input={
            "project":project, "task":"", "checkCommand":"ignored", "mode":"local",
            "sourceBranch":"refs/heads/main", "reviewMode":"immersion", "bbThreadId":"immersion-fixture",
        })["data"]
        assert immersion["review_mode"] == "immersion" and immersion["task"] and not immersion["check_command"]
        assert call("linked_review", threadId="immersion-fixture")["data"] == immersion["id"]
        for _ in range(2):
            stage_trace.unlink()
            explored = call("run_review", id=immersion["id"])["data"]
            assert not explored["error"], explored["error"]
            assert [(a["stage"], a["retry"]) for a in attempts()] == [("intent", False), ("map", False)]
            assert explored["thread"] == attempts()[-1]["thread"]
            v = explored["revisions"][-1]
            assert v["report"]["summary"] == "Checkout checks the journal before using the code."
            assert v["report"]["decisions"][0]["id"] == "D1" and v["layers"]["dependencies"]
            assert v["report"]["steps"][0]["next"] == [{"to":"S2", "label":"Unused"}]
            assert any(source["verified"] for source in v["sources"])
            assert not (v["report"]["scenarios"] or v["report"]["rechecks"] or v["layers"]["risks"]
                        or v["layers"]["questions"] or explored["feedback"] or v["additional_review"])
            assert "quality" not in v["layers"] and not v["check"]
        assert len(explored["revisions"]) == 2
        immersion_revision = {"id":immersion["id"], "revision":v["id"]}
        assert call("overhead", **immersion_revision, ensure=False)["data"] == []
        assert not call("find_more_issues", **immersion_revision)["ok"]
        assert not call("prepare_findings", **immersion_revision)["ok"]
        del env["READBACK_TEST_STAGE_TRACE"]
        source_input = {"project":project,"profile":profile,"task":"Открой DEMO-1 в fixture-tasks.",
                      "taskIsInstruction":True,"bbThreadId":"original-bb-thread","checkCommand":"","sourceBranch":"refs/heads/main","targetBranch":None,"mode":"local"}
        assert not call("create_review", input=dict(source_input, task=" "))["ok"]
        with_source = call("create_review",input=source_input)["data"]
        review_id = with_source["id"]
        assert call("linked_review", threadId="original-bb-thread")["data"] == review_id
        same_review = call("create_review", input=dict(source_input, task="Another draft"))["data"]
        assert same_review["id"] == review_id and same_review["task_instruction"] == with_source["task_instruction"]
        assert call("linked_review", threadId="other-bb-thread")["data"] is None
        assert with_source["task"] == "" and with_source["task_instruction"] == source_input["task"]
        denied = call("run_review",id=review_id)["data"]
        assert "Получение ТЗ" in denied["error"] and "DEMO-1" in denied["error"] and not denied["revisions"]
        instruction = "Открой DEMO-42."
        fixed = call("update_review_task",id=review_id,task=instruction,taskIsInstruction=True)["data"]
        assert not fixed["error"] and fixed["task_instruction"] == instruction
        env["READBACK_TEST_MULTIPLE_SOURCES"] = "1"
        ambiguous = call("run_review",id=review_id)["data"]
        assert "Уточните источник" in ambiguous["error"] and not ambiguous["revisions"]
        call("update_review_task",id=review_id,task="Открой DEMO-42 в fixture-tasks.",taskIsInstruction=True)
        imported = call("run_review",id=review_id)["data"]
        del env["READBACK_TEST_MULTIPLE_SOURCES"]
        assert not imported["error"], imported["error"]
        assert imported["task"] == "One use per customer."
        assert imported["revisions"][0]["layers"]["intent"][0]["quote"] == "One use"
        assert not call("update_review_task",id=review_id,task="Another brief")["ok"]
        wiki = call("create_review", input=dict(source_input, task="Прочитай https://notes.example.invalid/doc/123", bbThreadId="wiki-bb-thread"))["data"]
        loaded = call("run_review", id=wiki["id"])["data"]
        assert not loaded["error"], loaded["error"]
        assert loaded["task"] == "One use per customer." and loaded["revisions"]
        assert call("linked_review", threadId="wiki-bb-thread")["data"] == wiki["id"]
        print("Full review, immersion with two stages, correction, resume after 403, source selection, and linked review lookup passed.")


if __name__ == "__main__":
    server() if sys.argv[1] == "app-server" else smoke(sys.argv[1])
