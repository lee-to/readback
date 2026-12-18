#!/usr/bin/env python3
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import socketserver
import threading
import sys
import tempfile
import time


def report(fields, prompt):
    anchor = {'path': 'order.txt', 'line': 1}
    if 'brief' in fields:
        assert 'MCP' in prompt and 'Markdown' in prompt
        if 'DEMO-0' in prompt:
            return {'source': '', 'brief': 'One coupon', 'error': ''}
        if 'DEMO-2' in prompt:
            assert 'DEMO-1' in prompt and 'прочитай каждую' in prompt
            return {'source': 'DEMO-1, DEMO-2', 'brief': '# DEMO-1\nOne coupon\n\n# DEMO-2\nCancel the order', 'error': ''}
        return {'source': 'DEMO-1', 'brief': '# Задача\n\n- One coupon', 'error': ''}
    if 'items' in fields:
        assert 'не открывай файлы' in prompt.lower()
        if 'questions' not in fields:
            assert '"source_instruction"' in prompt and 'отдельную тему для каждой задачи' in prompt
            return {'items': [
                {'id': 'R1', 'title': 'DEMO-1 · Купон', 'quote': 'One coupon', 'criterion': 'Правило использования купона'},
                {'id': 'R2', 'title': 'DEMO-2 · Отмена', 'quote': 'Cancel the order', 'criterion': 'Как отменить заказ'},
            ]}
        result = {'items': [{'id': 'R1', 'title': 'Single coupon', 'quote': 'One coupon',
                             'criterion': 'Order accepts one coupon'}], 'questions': []}
    elif 'requirements' in fields:
        if 'summary' in fields:
            assert 'Читай файлы выбранной версии через git show' in prompt
            assert 'не включай посторонние изменения' in prompt
            return {'summary': 'Купон и отмена заказа', 'decisions': [], 'steps': [], 'requirements': [
                {'block': {'id': 'R1', 'text': 'Купон', 'implementation': 'Проверяется купон.',
                           'anchors': [anchor], 'source_explanations': ['Правило купона.']}, 'dependencies': []},
                {'block': {'id': 'R2', 'text': 'Отмена', 'implementation': 'Заказ можно отменить.',
                           'anchors': [{'path': 'order.txt', 'line': 2}], 'source_explanations': ['Правило отмены.']}, 'dependencies': []},
            ]}
        assert 'Можно читать весь репозиторий' in prompt and 'Данные Git-снимка:' not in prompt
        result = {'requirements': [{'block': {'id': 'R1', 'text': 'Single coupon', 'status': 'implemented',
                   'implementation': 'Checks the coupon.', 'anchors': [anchor], 'source_explanations': ['Checks the rule.']},
                   'dependencies': []}], 'decisions': [], 'steps': []}
    elif 'risks' in fields:
        assert 'Можно читать весь репозиторий' in prompt and 'Данные Git-снимка:' not in prompt
        result = {'summary': 'A single coupon per order.', 'acceptance_limit': '', 'scenarios': [],
                  'risks': [], 'questions': [], 'carried_answers': [], 'rechecks': [],
                  'quality': {'findings': [], 'limits': []}}
    elif 'findings' in fields:
        assert 'Можно читать весь репозиторий' in prompt and 'Данные Git-снимка:' not in prompt
        result = {'findings': []}
    elif 'scope' in fields:
        result = {'scope': 'within', 'scope_reason': 'The task requires one coupon.', 'cost': 'proportionate',
                  'cost_reason': 'One small change.', 'next_step': 'Check the rule.', 'duplicate_of': None}
    elif 'reasoning' in fields:
        result = {'verdict': 'fixed', 'reasoning': 'The rule is enforced.', 'anchors': [anchor]}
    elif 'verdict' in fields:
        assert 'Можно читать весь репозиторий' in prompt and 'Данные Git-снимка:' not in prompt
        result = {'verdict': 'reasonable', 'comment': 'A single rule is enough.'}
    else:
        raise AssertionError(fields)
    return result


switch_calls = []
immersion_calls = []
critical_started = threading.Event()
allow_failure = threading.Event()


class BbWorker(socketserver.StreamRequestHandler):
    def handle(self):
        request = json.loads(self.rfile.readline())
        assert request['key'] == 'test-key'
        repo = Path(request['repository'])
        workspace = Path(request['worktree'])
        assert (repo / 'dependency.txt').read_text() == (workspace / 'dependency.txt').read_text() == 'checkout only'
        assert (workspace / 'order.txt').read_text().startswith('one coupon')
        fields = json.loads(request['prompt'].splitlines()[-1])['properties']
        profile = (request['provider'], request['model'], request['effort'])
        thread_id = request['threadId']
        if thread_id == 'switch-thread':
            provider = profile[0]
            assert profile in {('pi', 'pi-test', 'medium'), ('acp-omp', 'omp-test', 'high'), ('acp-antigravity', 'agy-test', 'low')}
            stage = next((stage for stage in ('items', 'requirements', 'risks', 'findings') if stage in fields), 'other')
            switch_calls.append((provider, stage))
            if provider == 'pi' and stage == 'risks':
                critical_started.set()
                assert allow_failure.wait(12), 'timed out waiting for a changed profile'
                self.wfile.write(b'{"error":"fixture critical stage failed"}\n')
                return
        elif thread_id == 'immersion-thread':
            assert profile == ('pi', 'pi-test', 'medium')
            immersion_calls.append(next(field for field in ('brief', 'items', 'requirements') if field in fields))
        else:
            assert thread_id in {'original-thread', 'legacy-thread'}
            expected = ('pi', 'pi-test', 'medium') if thread_id == 'original-thread' else (None, None, None)
            assert profile == expected
        payload = {'output': '```json\n' + json.dumps(report(fields, request['prompt'])) + '\n```'}
        self.wfile.write((json.dumps(payload) + '\n').encode())


def test(engine, port):
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        repo = root / 'orders'
        repo.mkdir()
        env = os.environ | {'READBACK_BB_REVIEW': '1', 'READBACK_DATA_DIR': str(root / 'data'),
                            'READBACK_CODEX': str(root / 'missing-codex'), 'READBACK_BB_WORKER_PORT': str(port),
                            'READBACK_BB_WORKER_KEY': 'test-key'}

        def git(*args):
            return subprocess.check_output(['git', *args], cwd=repo, text=True)

        def call(command, *, ok=True, **args):
            raw = subprocess.check_output([engine, '--bb-bridge'], env=env, text=True,
                                          input=json.dumps({'command': command, 'args': args}))
            result = json.loads(raw)
            assert result['ok'] is ok, result
            return result.get('data') if ok else result['error']

        git('init', '-qb', 'main')
        file = repo / 'order.txt'
        file.write_text('coupon\n')
        (repo / 'dependency.txt').write_text('checkout only')
        git('add', '.')
        git('-c', 'user.name=Readback test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Base')
        project = call('add_project', path=str(repo))
        file.write_text('one coupon\n')
        before = git('status', '--porcelain')
        profile = {'provider': 'pi', 'model': 'pi-test', 'effort': 'medium'}
        review = call('create_review', input={'project': project, 'task': 'DEMO-0 через MCP', 'taskIsInstruction': True, 'mode': 'local',
                                              'checkCommand': 'git status --porcelain', 'sourceBranch': 'refs/heads/main', 'profile': profile, 'bbThreadId': 'original-thread'})
        review = call('run_review', id=review['id'])
        assert 'не подтвердил источник' in review['error'] and not review['revisions'] and not review['task']
        review = call('update_review_task', id=review['id'], task='DEMO-1 через MCP', taskIsInstruction=True)
        review = call('run_review', id=review['id'])
        assert review['task'] == '# Задача\n\n- One coupon'
        assert not review['error'], review['error']
        revision = review['revisions'][0]
        assert revision['profile'] == profile
        assert revision['sources'][0]['verified'] and 'one coupon' in revision['sources'][0]['excerpt']
        followup = {'id': review['id'], 'revision': revision['id']}
        assert not call('find_more_issues', **followup)['error']
        until = time.monotonic() + 15
        while time.monotonic() < until:
            jobs = call('overhead', **followup, ensure=False)
            if jobs[0]['state'] == 'done':
                assert jobs[0]['verdict'] == 'reasonable'
                break
            if jobs[0]['state'] == 'failed':
                raise AssertionError(jobs)
            time.sleep(.15)
        else:
            raise AssertionError('Background assessment did not finish')
        note = {'revision': revision['id'], 'block': 'R1', 'text': 'Проверь правило повторно.'}
        call('save_feedback', id=review['id'], feedback=note)
        file.write_text('one coupon (fixed)\n')
        checked = call('focus_review', **followup, target='note/0', recheck=True)
        file.write_text('one coupon\n')
        assert checked['revisions'][0]['focus']['note/0'][0]['verdict'] == 'fixed'
        sandboxed = call('review_action', **followup, action='check')
        assert 'локально' in sandboxed['error']
        checked = call('review_action', **followup, action='checkLocal')
        assert checked['revisions'][0]['check']['stdout'] == before
        assert 'автономном' in call('review_models', ok=False, project=project)
        assert 'автономном' in call('agent_status', ok=False)
        legacy = call('create_review', input={'project': project, 'task': 'One coupon', 'mode': 'local',
                                              'checkCommand': '', 'sourceBranch': 'refs/heads/main',
                                              'profile': {'model': 'old-codex-model', 'effort': 'high'}, 'bbThreadId': 'legacy-thread'})
        assert not call('run_review', id=legacy['id'])['error']
        assert git('status', '--porcelain') == before and file.read_text() == 'one coupon\n'
        omp = {'provider': 'acp-omp', 'model': 'omp-test', 'effort': 'high'}
        agy = {'provider': 'acp-antigravity', 'model': 'agy-test', 'effort': 'low'}
        switch = call('create_review', input={'project': project, 'task': 'One coupon', 'mode': 'local',
                                              'checkCommand': '', 'sourceBranch': 'refs/heads/main',
                                              'profile': profile, 'bbThreadId': 'switch-thread'})
        switch_id = switch['id']
        assert call('review_execution', id=switch_id) == profile
        with ThreadPoolExecutor(max_workers=1) as executor:
            running = executor.submit(call, 'run_review', id=switch_id)
            try:
                assert critical_started.wait(12)
                assert call('update_review_execution', id=switch_id, profile=omp) == omp
                assert call('review_execution', id=switch_id) == omp
            finally:
                allow_failure.set()
            assert running.result()['error'].startswith('3/3')
        resumed = call('run_review', id=switch_id)
        assert not resumed['error'], resumed['error']
        version = resumed['revisions'][0]
        assert version['profile'] == omp
        assert version['layers']['stage_profiles'] == [profile, profile, omp]
        assert [(provider, stage) for provider, stage in switch_calls if stage in ('items','requirements','risks')] == [
            ('pi','items'), ('pi','requirements'), ('pi','risks'), ('acp-omp','risks')]
        assert call('update_review_execution', id=switch_id, profile=agy) == agy
        extra = call('find_more_issues', id=switch_id, revision=version['id'])['revisions'][0]
        assert extra['profile'] == omp and extra['additional_review']['profile'] == agy
        assert ('acp-antigravity', 'findings') in switch_calls
        rerun = call('run_review', id=switch_id)
        assert not rerun['error'] and len(rerun['revisions']) == 2, rerun['error']
        assert rerun['revisions'][-1]['profile'] == agy
        assert 'stage_profiles' not in rerun['revisions'][-1]['layers']
        git('switch', '-qc', 'feature/tasks')
        file.write_text('one coupon\ncancellation in feature branch\n')
        git('-c', 'user.name=Readback test', '-c', 'user.email=test@example.invalid', 'commit', '-qam', 'Two tasks')
        git('switch', '-q', 'main')
        file.write_text('one coupon\n')
        immersion = call('create_review', input={
            'project': project, 'reviewMode': 'immersion', 'mode': 'commits',
            'sourceBranch': 'refs/heads/feature/tasks', 'targetBranch': 'refs/heads/main', 'checkCommand': '',
            'task': 'Загрузи DEMO-1 и DEMO-2 из Jira.', 'taskIsInstruction': True,
            'profile': profile, 'bbThreadId': 'immersion-thread',
        })
        immersion = call('run_review', id=immersion['id'])
        assert not immersion['error'], immersion['error']
        assert immersion_calls == ['brief', 'items', 'requirements']
        revision = immersion['revisions'][0]
        assert [topic['text'].split(' · ')[0] for topic in revision['report']['requirements']] == ['DEMO-1', 'DEMO-2']
        assert any(source['verified'] and 'cancellation in feature branch' in source['excerpt'] for source in revision['sources'])
        assert git('symbolic-ref', 'HEAD').strip() == 'refs/heads/main'
        assert git('status', '--porcelain') == before and file.read_text() == 'one coupon\n'
        assert call('overhead', id=immersion['id'], revision=revision['id'], ensure=False) == []
        print('Immersion loaded both tasks and used code from the selected branch without switching the checkout.')
        print('Provider changes survived an active run, resumed stage three, and were used for both follow-up and full re-review.')
        print(f"{profile['provider']} fetched requirements, review and rechecks passed without Codex or changes to the checkout.")


if __name__ == '__main__':
    engine = str(Path(sys.argv[1]).resolve())
    with socketserver.ThreadingTCPServer(('127.0.0.1', 0), BbWorker) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            test(engine, server.server_address[1])
        finally:
            server.shutdown()
