#!/usr/bin/env python3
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
    if 'items' in fields:
        assert 'Не открывай файлы' in prompt
        result = {'items': [{'id': 'R1', 'title': 'Single coupon', 'quote': 'One coupon',
                             'criterion': 'Order accepts one coupon'}], 'questions': []}
    elif 'requirements' in fields:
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
    elif 'verdict' in fields:
        assert 'Можно читать весь репозиторий' in prompt and 'Данные Git-снимка:' not in prompt
        result = {'verdict': 'reasonable', 'comment': 'A single rule is enough.'}
    else:
        raise AssertionError(fields)
    return result


class BbWorker(socketserver.StreamRequestHandler):
    def handle(self):
        request = json.loads(self.rfile.readline())
        assert request['key'] == 'test-key' and request['threadId'] == 'original-thread'
        repo = Path(request['repository'])
        workspace = Path(request['worktree'])
        assert (repo / 'dependency.txt').read_text() == (workspace / 'dependency.txt').read_text() == 'checkout only'
        assert (workspace / 'order.txt').read_text() == 'one coupon\n'
        assert (request['provider'], request['model'], request['effort']) == ('pi', 'pi-test', 'medium')
        fields = json.loads(request['prompt'].splitlines()[-1])['properties']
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

        def call(command, **args):
            raw = subprocess.check_output([engine, '--bb-bridge'], env=env, text=True,
                                          input=json.dumps({'command': command, 'args': args}))
            result = json.loads(raw)
            assert result['ok'], result
            return result['data']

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
        review = call('create_review', input={'project': project, 'task': 'One coupon', 'mode': 'local',
                                              'checkCommand': '', 'sourceBranch': 'refs/heads/main', 'profile': profile, 'bbThreadId': 'original-thread'})
        review = call('run_review', id=review['id'])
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
        assert git('status', '--porcelain') == before and file.read_text() == 'one coupon\n'
        print(f"{profile['provider']} review and background checks passed without Codex or changes to the checkout.")


if __name__ == '__main__':
    engine = str(Path(sys.argv[1]).resolve())
    with socketserver.ThreadingTCPServer(('127.0.0.1', 0), BbWorker) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            test(engine, server.server_address[1])
        finally:
            server.shutdown()
