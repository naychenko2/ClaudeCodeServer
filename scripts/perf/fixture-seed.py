#!/usr/bin/env python3
# CP2-00: засев датасета UI-замеров на стенде (§6.4): проект, 200 чатов, 30 фич
# (каждая с привязанным чатом — связь чат×фича), 5 архивных.
# Устойчив к повтору: ищет проект по названию «CP2-00 Perf» и переиспользует.
import json
import os
import sys
import time
import urllib.request

BASE = os.environ.get('CPW2_BASE_URL')
TOKEN = open(sys.argv[1]).read().strip()
PROJECT_ID_FILE = sys.argv[2]

def req(method, path, body=None):
    r = urllib.request.Request(BASE + path, method=method,
                               data=json.dumps(body).encode() if body is not None else None,
                               headers={'Content-Type': 'application/json',
                                        'Authorization': 'Bearer ' + TOKEN})
    with urllib.request.urlopen(r) as resp:
        data = resp.read()
        return json.loads(data) if data else {}


# Проект «CP2-00 Perf»: ищем по названию, создаём при отсутствии
projects = req('GET', '/api/projects')
project = next((p for p in projects if p.get('name') == 'CP2-00 Perf'), None)
if project:
    pid = project['id']
    print('проект уже есть:', pid)
else:
    p = req('POST', '/api/projects', {'name': 'CP2-00 Perf', 'rootPath': '/home/an/cpw2-perf-projects/cp2-perf', 'createDirectory': True})
    pid = p['id']
    print('проект создан:', pid)
open(PROJECT_ID_FILE, 'w').write(pid)

# 200 чатов и 30 фич с привязанными чатами (связь чат×фича), 5 архивных
existing = req('GET', f'/api/projects/{pid}/sessions')
print('чатов в проекте уже:', len(existing))
need_chats = max(0, 200 - len(existing))
for i in range(need_chats):
    req('POST', f'/api/projects/{pid}/sessions', {'mode': 'acceptEdits', 'name': f'CP2-00 чат {i}'})
print('создано чатов:', need_chats)

features = req('GET', f'/api/tasks?doneDays=0&projectId={pid}')
n_feat = sum(1 for t in features if t.get('role') == 'feature')
for i in range(max(0, 30 - n_feat)):
    req('POST', f'/api/tasks?projectId={pid}', {'title': f'CP2-00 фича {i}', 'role': 'feature'})
print('фич всего:', max(n_feat, 30))

archived = [s for s in existing if s.get('archivedAt')]
need_arch = max(0, 5 - len(archived))
for s in existing[:need_arch]:
    req('PUT', f'/api/chats/{s["id"]}/archived', {'archived': True})
print('архивных:', max(len(archived), 5))
print('SEED-DONE', pid)