"""Exercise commit-only reviews against a dirty, unrelated checkout and a moving branch."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

exe = Path(sys.argv[1]).resolve()
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    repo = root / "repo"
    repo.mkdir()
    env = {**os.environ, "READBACK_DATA_DIR": str(root / "data"),
           "READBACK_CODEX": str(Path(__file__).with_name("layered_review.py").resolve())}

    def git(*args):
        return subprocess.check_output(["git", *args], cwd=repo, text=True).strip()

    def rpc(command, **args):
        payload = json.dumps({"command": command, "args": args})
        reply = json.loads(subprocess.check_output([exe, "--bb-bridge"], env=env, input=payload, text=True))
        assert reply["ok"], reply
        return reply["data"]

    def checkout_state():
        return (git("symbolic-ref", "HEAD"), git("rev-parse", "HEAD"), git("diff", "--cached"),
                git("diff"), git("status", "--porcelain"), (repo / "scratch.txt").read_bytes(),
                git("worktree", "list", "--porcelain"))

    git("init", "-qb", "main")
    git("config", "user.name", "Readback test")
    git("config", "user.email", "fixture@example.invalid")
    promo = repo / "promo.txt"
    promo.write_text("baseline\n")
    git("add", ".")
    git("commit", "-qm", "baseline")
    git("switch", "-qc", "feature/topic")
    promo.write_text("feature evidence\n")
    git("commit", "-qam", "feature")
    first = git("rev-parse", "HEAD")
    promo.write_text("updated feature evidence\n")
    git("commit", "-qam", "fix")
    second = git("rev-parse", "HEAD")
    ref = "refs/remotes/origin/feature/topic"
    git("update-ref", ref, first)
    git("switch", "-q", "main")
    promo.write_text("unrelated staged content\n")
    git("add", "promo.txt")
    promo.write_text("unrelated unstaged content\n")
    (repo / "scratch.txt").write_text("private draft\n")
    before = checkout_state()
    project = rpc("add_project", path=str(repo))

    def create(source, target):
        return rpc("create_review", input={"project": project, "task":"One use", "mode":"commits",
                   "sourceBranch":source, "targetBranch":target, "checkCommand":""})

    root_review = create("refs/heads/main", None)
    assert root_review["base"] == git("hash-object", "-t", "tree", "/dev/null")
    rpc("delete_review", id=root_review["id"])
    review = create(ref, "refs/heads/main")
    rid = review["id"]
    assert review["worktree"] == str(repo.resolve())
    assert review["source_head"] == first and review["base"] == git("rev-parse", "main")
    result = rpc("run_review", id=rid)
    assert not result["error"], result["error"]
    revision = result["revisions"][-1]
    assert revision["tree"] == git("rev-parse", first+"^{tree}")
    assert revision["files"] == ["promo.txt"] and not revision["has_working_changes"]
    assert any(s["verified"] and s["excerpt"] == "feature evidence" for s in revision["sources"])
    assert checkout_state() == before
    assert "команды" in rpc("review_action",id=rid,revision=revision["id"],action="check")["error"]
    rpc("answer_question", id=rid, revision=revision["id"], question=0, answer="Allow after cancellation")
    git("update-ref", ref, second)
    result = rpc("run_review", id=rid)
    assert not result["error"], result["error"]
    latest = result["revisions"][-1]
    assert latest["tree"] == git("rev-parse", second+"^{tree}") and latest["changes_since_previous"] == ["promo.txt"]
    assert any(s["verified"] and s["excerpt"] == "updated feature evidence" for s in latest["sources"])
    rpc("delete_review", id=rid)
    assert checkout_state() == before
    print("Commit-only review and re-review verified; branch, index, files and worktree list preserved.")
