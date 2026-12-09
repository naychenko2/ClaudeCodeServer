# coding: utf-8
"""Тесты селектора затронутых тест-проектов (scripts/tests-affected.sh).

Фикстуры — статические списки git-diff-строк (name-only и name-status): исторические
git-объекты не нужны, прогон зелёный и в shallow-чекауте CI. Реальные SHA кандидата
сверяются отдельно локальной командой (docs/operations/testing.md).
"""
import glob
import json
import os
import re
import subprocess
import unittest

_here = os.path.dirname(os.path.abspath(__file__))
ROOT = subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=_here,
                      capture_output=True, text=True, check=True).stdout.strip()
SCRIPT = os.path.join(ROOT, "scripts", "tests-affected.sh")

MONOLITH = "backend/ClaudeHomeServer.Tests/ClaudeHomeServer.Tests.csproj"
PERSONAS = "backend/ClaudeHomeServer.Personas.Tests/ClaudeHomeServer.Personas.Tests.csproj"
GUARDS = "backend/ClaudeHomeServer.Guards.Tests/ClaudeHomeServer.Guards.Tests.csproj"
IMAGES = "backend/ClaudeHomeServer.Images.Tests/ClaudeHomeServer.Images.Tests.csproj"
TEAM = "backend/ClaudeHomeServer.Team.Tests/ClaudeHomeServer.Team.Tests.csproj"
TASKS = "backend/ClaudeHomeServer.Tasks.Tests/ClaudeHomeServer.Tasks.Tests.csproj"
CODEGRAPH = "backend/ClaudeHomeServer.CodeGraph.Tests/ClaudeHomeServer.CodeGraph.Tests.csproj"
TURN = "backend/ClaudeHomeServer.Turn.Tests/ClaudeHomeServer.Turn.Tests.csproj"
VIDEOEDITOR = "backend/ClaudeHomeServer.VideoEditor.Tests/ClaudeHomeServer.VideoEditor.Tests.csproj"
CHATCONTEXT = "backend/ClaudeHomeServer.ChatContext.Tests/ClaudeHomeServer.ChatContext.Tests.csproj"
CORE = "backend/ClaudeHomeServer.Core/ClaudeHomeServer.Core.csproj"
MAIN = "backend/ClaudeHomeServer/ClaudeHomeServer.csproj"

# Фиксированный словарь кодов правил — шапка tests-affected.sh
RULE_CODES = {"own", "graph", "soft", "external-map", "adr-contract",
              "claude-md", "docs-add-delete", "fallback-all"}


def run(lines, args=("-",)):
    """Запуск селектора: строки diff уходят на stdin (args=("-v","-") — с диагностикой)."""
    stdin = "".join(line + "\n" for line in lines)
    return subprocess.run(["bash", SCRIPT, *args], input=stdin, cwd=ROOT,
                          capture_output=True, text=True, timeout=300)


def out(lines, args=("-",)):
    proc = run(lines, args)
    assert proc.returncode == 0, f"exit={proc.returncode}: {proc.stderr}"
    return proc.stdout.splitlines()


def all_test_projects():
    """Полный набор *.Tests.csproj текущего дерева — динамически, без константы."""
    found = []
    for path in glob.glob(os.path.join(ROOT, "backend", "**", "*.csproj"), recursive=True):
        rel = os.path.relpath(path, ROOT).replace(os.sep, "/")
        if "/bin/" in rel or "/obj/" in rel or "/node_modules/" in rel:
            continue
        if rel.endswith(".Tests.csproj"):
            found.append(rel)
    return sorted(found)


def explain(lines, args=("--explain", "-")):
    """Запуск селектора в режиме --explain: stdout — один JSON-объект."""
    proc = run(lines, args=args)
    assert proc.returncode == 0, f"exit={proc.returncode}: {proc.stderr}"
    return json.loads(proc.stdout)


def all_csproj():
    """Полный набор всех .csproj текущего дерева — для фолбэка режима --projects."""
    found = []
    for path in glob.glob(os.path.join(ROOT, "backend", "**", "*.csproj"), recursive=True):
        rel = os.path.relpath(path, ROOT).replace(os.sep, "/")
        if "/bin/" in rel or "/obj/" in rel or "/node_modules/" in rel:
            continue
        found.append(rel)
    return sorted(found)


def reverse_graph():
    """Обратный граф ProjectReference — независимая реализация контракта для оракула."""
    graph = {}
    for path in glob.glob(os.path.join(ROOT, "backend", "**", "*.csproj"), recursive=True):
        rel = os.path.relpath(path, ROOT).replace(os.sep, "/")
        if "/bin/" in rel or "/obj/" in rel or "/node_modules/" in rel:
            continue
        with open(os.path.join(ROOT, rel), encoding="utf-8") as f:
            text = f.read().replace("\n", " ")
        for tag in re.findall(r"<ProjectReference[^>]*>", text):
            inc = re.search(r'Include="([^"]+)"', tag)
            if not inc:
                continue
            target = os.path.normpath(os.path.join(os.path.dirname(rel),
                                                  inc.group(1).replace("\\", "/")))
            soft = 'referenceoutputassembly="false"' in tag.lower()
            graph.setdefault(target, []).append((rel, soft))
    return graph


def closure(seeds):
    """Замыкание: мягкое ребро входит в набор, но дальше от него не идёт."""
    graph = reverse_graph()
    seen, expanded, queue = set(seeds), set(), list(seeds)
    while queue:
        cur = queue.pop(0)
        if cur in expanded:
            continue
        expanded.add(cur)
        for dep, soft in graph.get(cur, []):
            seen.add(dep)
            if not soft:
                queue.append(dep)
    return sorted(p for p in seen if p.endswith(".Tests.csproj"))


class СелекторЗатронутыхТестов(unittest.TestCase):

    def test_граф_projectreference_замыкается_транзитивно(self):
        # файл Core: прямых владельцев нет среди тест-проектов, но через Main и
        # жёсткие ссылки должны выйти транзитивные потребители
        got = out(["M\tbackend/ClaudeHomeServer.Core/Models/Session.cs"])
        self.assertEqual(closure([CORE]), got)
        self.assertIn(MONOLITH, got)
        self.assertGreater(len(got), 1, "транзитивное замыкание не дало ни одного потребителя")

    def test_мягкое_ребро_входит_в_набор_но_не_замыкается(self):
        # __stub: на него ссылается только Main с ReferenceOutputAssembly=false →
        # замыкания графа нет. Но repo-wide сторожи (SourceLinkGuardTests,
        # SsrfSafeHandlerTests, DirectProjectAccessGuardTests) перечисляют
        # backend/**/*.cs с исключением *.Tests — modules/ попадает, поэтому
        # карта даёт монолит и Guards.Tests
        self.assertEqual(sorted([MONOLITH, GUARDS]),
                        out(["M\tbackend/modules/__stub/StubModule.cs"]))

    def test_feature_page_header_читаётся_и_tasks_tests(self):
        # FeatureQueuePolicyTests читает этот файл точечно (список QUEUE_DENIED)
        self.assertEqual(sorted([MONOLITH, PERSONAS, TASKS, CODEGRAPH]),
                        out(["M\tfrontend/src/components/feature/FeaturePageHeader.tsx"]))

    def test_исходники_чужих_тест_проектов_тянут_codegraph(self):
        # ConsumersTailContributorTests читает *.cs из Guards.Tests и
        # ClaudeHomeServer.Tests по ContractGuardMap — правка любого файла
        # этих проектов выбирает CodeGraph.Tests
        got = out(["M\tbackend/ClaudeHomeServer.Guards.Tests/Services/DirectProjectAccessGuardTests.cs"])
        self.assertIn(GUARDS, got)
        self.assertIn(CODEGRAPH, got)
        got = out(["M\tbackend/ClaudeHomeServer.Tests/Subsystems/SourceLinkGuardTests.cs"])
        self.assertIn(MONOLITH, got)
        self.assertIn(CODEGRAPH, got)

    def test_общий_конфиг_backend_даёт_полный_набор(self):
        self.assertEqual(all_test_projects(), out(["M\tbackend/Directory.Build.props"]))

    def test_frontend_src_даёт_монолит_personas_i_codegraph(self):
        # CodeGraph.Tests строит TS-граф по всему frontend/src (TypeScriptGraphProviderTests)
        self.assertEqual(sorted([MONOLITH, PERSONAS, CODEGRAPH]), out(["M\tfrontend/src/lib/models.ts"]))

    def test_teamMechanics_читаётся_и_team_tests(self):
        # TeamMechanicsCatalogTests читает этот файл точечно — он единственный такой читатель
        self.assertEqual(sorted([MONOLITH, PERSONAS, TEAM, CODEGRAPH]),
                        out(["M\tfrontend/src/features/team/teamMechanics.ts"]))

    def test_frontend_modules_даёт_монолит(self):
        self.assertEqual([MONOLITH], out(["M\tfrontend/modules/notes/subsystem.tsx"]))

    def test_карта_фич_даёт_монолит(self):
        self.assertEqual([MONOLITH], out(["M\tdocs/architecture/features.md"]))

    def test_agent_install_даёт_монолит(self):
        self.assertEqual([MONOLITH], out(["M\tdeploy/agent-install/install.sh"]))

    def test_площадка_selectel_даёт_монолит(self):
        # шаблон и compose-файлы площадки читают SelectelLocalTemplateTests/SelectelComposeGuardTests
        self.assertEqual([MONOLITH], out(["M\tdeploy/selectel/dify-compose.yml"]))

    def test_воркер_audio_даёт_images(self):
        self.assertEqual([IMAGES], out(["M\tdeploy/comfyui/audio/workers/worker_acestep.py"]))

    def test_карта_проекта_даёт_guards_и_замыкание_графа(self):
        got = out(["M\tCLAUDE.md"])
        self.assertIn(GUARDS, got)
        self.assertIn(MONOLITH, got, "от Guards.Tests не пошло обычное замыкание графа")

    def test_вложенная_карта_даёт_guards_и_свой_проект(self):
        got = out(["M\tbackend/ClaudeHomeServer.ImageEditor/CLAUDE.md"])
        self.assertIn(GUARDS, got)
        self.assertIn("backend/ClaudeHomeServer.ImageEditor.Tests/ClaudeHomeServer.ImageEditor.Tests.csproj", got)

    def test_добавление_документа_даёт_guards_и_монолит(self):
        self.assertEqual(sorted([GUARDS, MONOLITH]), out(["A\tdocs/adr/ADR-999-new-test.md"]))

    def test_удаление_цели_ссылки_из_карты_даёт_guards_и_монолит(self):
        # docs/features/image-editor.md — живая цель ссылки из карты
        self.assertEqual(sorted([GUARDS, MONOLITH]), out(["D\tdocs/features/image-editor.md"]))

    def test_rename_разбирается_по_обоим_путям(self):
        got = out(["R100\tdocs/features/image-editor.md\tdocs/features/image-editor-v2.md"])
        self.assertEqual(sorted([GUARDS, MONOLITH]), got)
        # rename файла между тест-проектами: затронуты оба пути — старый и новый владелец
        got = out(["R100\tbackend/ClaudeHomeServer.Tasks.Tests/OldFile.cs\tbackend/ClaudeHomeServer.Skills.Tests/NewFile.cs"])
        self.assertIn("backend/ClaudeHomeServer.Tasks.Tests/ClaudeHomeServer.Tasks.Tests.csproj", got)
        self.assertIn("backend/ClaudeHomeServer.Skills.Tests/ClaudeHomeServer.Skills.Tests.csproj", got)

    def test_правка_содержимого_документа_ничего_не_даёт(self):
        # M-правка документа (в т.ч. цели ссылки из карты) не меняет исход сторожа
        self.assertEqual([], out(["M\tdocs/design/guidelines.md"]))

    def test_контракты_adr_дают_своих_читателей(self):
        # M-правка контрактов ADR: эти .NET-тесты читают их текст —
        # TurnEventsMapContractTests, VideoContractExamplesTests, ChatContextContractsTests,
        # MediaFormatContractExamplesTests. Для ADR-023 монолит приходит и по графу:
        # он ссылается на ChatContext.Tests жёстко (ClaudeHomeServer.Tests.csproj:212).
        self.assertEqual([TURN], out(["M\tdocs/adr/ADR-013-turn-event-bus.md"]))
        self.assertEqual([VIDEOEDITOR], out(["M\tdocs/adr/ADR-022-video-editor.md"]))
        self.assertEqual(sorted([MONOLITH, CHATCONTEXT]), out(["M\tdocs/adr/ADR-023-contracts.md"]))
        self.assertEqual([MONOLITH], out(["M\tdocs/adr/ADR-025-contracts.md"]))

    def test_adr_statusy_dobavlyayut_guards_i_monolit(self):
        # A/D/R того же ADR — как для любого docs/: Guards+монолит, плюс точечный читатель
        for line in ("A\tdocs/adr/ADR-013-turn-event-bus.md",
                    "D\tdocs/adr/ADR-013-turn-event-bus.md",
                    "R100\tdocs/adr/ADR-013-turn-event-bus.md\t"
                    "docs/adr/ADR-013-turn-event-bus-v2.md"):
            got = out([line])
            self.assertIn(GUARDS, got, line)
            self.assertIn(MONOLITH, got, line)
            self.assertIn(TURN, got, line)

    def test_неизвестный_путь_даёт_полный_набор(self):
        full = all_test_projects()
        self.assertEqual(full, out(["M\ttools/whatever.txt"]))
        self.assertEqual(full, out(["M\tdeploy/unknown-helper/run.sh"]))

    def test_scripts_i_github_дают_полный_набор(self):
        full = all_test_projects()
        self.assertEqual(full, out(["M\t.github/workflows/ci.yml"]))
        self.assertEqual(full, out(["M\tscripts/tests-affected.sh"]))

    def test_общие_package_toolchain_конфиги_дают_полный_набор(self):
        full = all_test_projects()
        for path in ("frontend/package.json", "frontend/package-lock.json",
                    "frontend/tsconfig.json", "frontend/vite.config.ts",
                    "frontend/playwright.config.ts", "frontend/eslint.config.js",
                    "global.json"):
            self.assertEqual(full, out([f"M\t{path}"]), path)

    def test_остальной_frontend_не_даёт_net_владельцев(self):
        self.assertEqual([], out(["A\tfrontend/e2e/qa/chat-new.qa.spec.ts",
                                 "M\tfrontend/public/icon.svg",
                                 "M\tfrontend/tests/unit.test.ts"]))

    def test_пустой_вход_даёт_пустой_вывод(self):
        self.assertEqual([], out([]))

    def test_вход_без_статусов_консервативен_для_документов(self):
        # name-only: статус неизвестен → цель карты/документ трактуем как A/D/R
        got = out(["docs/design/guidelines.md", "frontend/src/lib/models.ts"])
        self.assertIn(GUARDS, got)
        self.assertIn(MONOLITH, got)
        self.assertIn(PERSONAS, got)

    def test_вывод_отсортирован_уникален_и_без_диагностики(self):
        got = out(["M\tfrontend/src/lib/models.ts", "M\tCLAUDE.md", "M\tCLAUDE.md",
                   "M\tbackend/ClaudeHomeServer.Core/Models/Session.cs"])
        self.assertEqual(sorted(set(got)), got)
        self.assertTrue(all(p.endswith(".Tests.csproj") for p in got), got)
        self.assertFalse(any("FULL" in p or "файл" in p for p in got), got)

    def test_причины_уходят_в_stderr_а_не_в_stdout(self):
        proc = run(["M\tfrontend/src/lib/models.ts"], args=("-v", "-"))
        self.assertEqual(0, proc.returncode)
        self.assertIn("frontend/src/lib/models.ts", proc.stderr)
        self.assertTrue(all(p.endswith(".Tests.csproj") for p in proc.stdout.splitlines()),
                       proc.stdout)

    def test_сбой_разбора_ненулевой_exit(self):
        bad_status = run(["M\tfrontend/src/a.ts", "XX\tsome/file"])
        self.assertNotEqual(0, bad_status.returncode)
        self.assertEqual("", bad_status.stdout)
        bad_rename = run(["R100\tdocs/features/old.md"])
        self.assertNotEqual(0, bad_rename.returncode)
        self.assertEqual("", bad_rename.stdout)

    def test_сбой_git_ненулевой_exit_и_пустой_stdout(self):
        proc = run([], args=("definitely-not-a-revision",))
        self.assertNotEqual(0, proc.returncode)
        self.assertEqual("", proc.stdout)

    # --- режим --explain: JSON с причинами отбора ---

    def test_explain_фронт_источник_карта_внешних_чтений(self):
        d = explain(["M\tfrontend/src/lib/models.ts"])
        self.assertIsNone(d["base"], "у входа из stdin базы нет")
        self.assertIsNone(d["fallback"])
        self.assertEqual(sorted([MONOLITH, PERSONAS, CODEGRAPH]),
                         sorted(p["path"] for p in d["projects"]))
        for p in d["projects"]:
            self.assertIn({"file": "frontend/src/lib/models.ts", "rule": "external-map"},
                          p["reasons"], p["path"])
            self.assertTrue(all(r["rule"] in RULE_CODES for r in p["reasons"]), p)

    def test_explain_бэкенд_файл_прямой_владелец_и_граф(self):
        d = explain(["M\tbackend/ClaudeHomeServer.Core/Models/Session.cs"])
        self.assertIsNone(d["fallback"])
        self.assertEqual(closure([CORE]), [p["path"] for p in d["projects"]])
        mono = next(p for p in d["projects"] if p["path"] == MONOLITH)
        self.assertIn({"file": "backend/ClaudeHomeServer.Core/Models/Session.cs",
                       "rule": "graph"}, mono["reasons"])
        for p in d["projects"]:
            self.assertTrue(all(r["rule"] in RULE_CODES for r in p["reasons"]), p)

    def test_explain_фолбэк_причина_и_все_проекты(self):
        d = explain(["M\ttools/whatever.txt"])
        self.assertIsNotNone(d["fallback"])
        self.assertEqual(all_test_projects(), [p["path"] for p in d["projects"]])
        for p in d["projects"]:
            self.assertIn({"file": "tools/whatever.txt", "rule": "fallback-all"},
                          p["reasons"], p["path"])

    def test_explain_коды_правил_не_выходят_за_словарь(self):
        # разные классы файлов: карта, CLAUDE.md, ADR, мягкое ребро, docs A/D
        for line in ("M\tCLAUDE.md", "A\tdocs/adr/ADR-013-turn-event-bus.md",
                     "A\tdocs/adr/ADR-999-new-test.md",
                     "M\tbackend/modules/__stub/StubModule.cs",
                     "M\tfrontend/modules/notes/subsystem.tsx",
                     "M\tdeploy/comfyui/audio/workers/worker_acestep.py",
                     "M\tbackend/ClaudeHomeServer.Core/Models/Session.cs"):
            d = explain([line])
            for p in d["projects"]:
                self.assertTrue(all(r["rule"] in RULE_CODES for r in p["reasons"]),
                                (line, p))

    def test_explain_claude_md_adr_i_docs_получают_свои_коды(self):
        d = explain(["M\tCLAUDE.md"])
        guards = next(p for p in d["projects"] if p["path"] == GUARDS)
        self.assertIn({"file": "CLAUDE.md", "rule": "claude-md"}, guards["reasons"])
        d = explain(["M\tdocs/adr/ADR-013-turn-event-bus.md"])
        turn = next(p for p in d["projects"] if p["path"] == TURN)
        self.assertIn({"file": "docs/adr/ADR-013-turn-event-bus.md",
                       "rule": "adr-contract"}, turn["reasons"])
        d = explain(["A\tdocs/adr/ADR-999-new-test.md"])
        for proj in (GUARDS, MONOLITH):
            p = next(x for x in d["projects"] if x["path"] == proj)
            self.assertIn({"file": "docs/adr/ADR-999-new-test.md",
                           "rule": "docs-add-delete"}, p["reasons"], proj)

    def test_explain_прямой_владелец_получает_код_own(self):
        # в режиме тестов сам Core-проект в вывод не попадает (не *.Tests),
        # код own виден только в --projects
        d = explain(["M\tbackend/ClaudeHomeServer.Core/Models/Session.cs"],
                    args=("--explain", "--projects", "-"))
        core = next(p for p in d["projects"] if p["path"] == CORE)
        self.assertIn({"file": "backend/ClaudeHomeServer.Core/Models/Session.cs",
                       "rule": "own"}, core["reasons"])

    def test_explain_набор_совпадает_с_обычным_выводом(self):
        # 5 зафиксированных входов из существующих кейсов: список без флага
        # равен списку projects[].path из --explain
        for line in ("M\tfrontend/src/lib/models.ts",
                     "M\tbackend/ClaudeHomeServer.Core/Models/Session.cs",
                     "M\tCLAUDE.md",
                     "M\tdocs/adr/ADR-013-turn-event-bus.md",
                     "M\ttools/whatever.txt"):
            plain = out([line])
            d = explain([line])
            self.assertEqual(plain, [p["path"] for p in d["projects"]], line)

    def test_explain_мягкое_ребро_видно_в_режиме_проектов(self):
        # __stub тянет Main только ради порядка сборки: у Main причина — soft
        d = explain(["M\tbackend/modules/__stub/StubModule.cs"],
                    args=("--explain", "--projects", "-"))
        main = next(p for p in d["projects"] if p["path"] == MAIN)
        self.assertIn({"file": "backend/modules/__stub/StubModule.cs", "rule": "soft"},
                      main["reasons"])

    def test_explain_base_sha_из_аргумента(self):
        expected = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT,
                                  capture_output=True, text=True,
                                  check=True).stdout.strip()
        d = explain([], args=("--explain", "HEAD"))
        self.assertEqual(expected, d["base"])

    # --- режим --projects: все затронутые .csproj ---

    def test_projects_печатает_все_затронутые_csproj(self):
        line = ["M\tbackend/ClaudeHomeServer.Core/Models/Session.cs"]
        got = out(line, args=("--projects", "-"))
        self.assertTrue(all(p.endswith(".csproj") for p in got), got)
        tests_mode = out(line)
        self.assertTrue(set(tests_mode) <= set(got),
                        "режим проектов должен покрывать набор тест-проектов")
        self.assertIn(CORE, got, "изменённый проект не попал в набор")
        self.assertIn(MAIN, got, "проекты без тест-зависимых не попали в набор")

    def test_projects_фолбэк_все_csproj(self):
        # неизвестный путь и общий конфиг backend/ — фолбэк «все» в режиме проектов
        self.assertEqual(all_csproj(),
                         out(["M\ttools/x.txt"], args=("--projects", "-")))
        self.assertEqual(all_csproj(),
                         out(["M\tbackend/Directory.Build.props"],
                             args=("--projects", "-")))

    def test_explain_и_projects_комбинируются(self):
        line = ["M\tbackend/ClaudeHomeServer.Core/Models/Session.cs"]
        d = explain(line, args=("--explain", "--projects", "-"))
        self.assertEqual(sorted(out(line, args=("--projects", "-"))),
                         sorted(p["path"] for p in d["projects"]))
        self.assertTrue(any(not p["path"].endswith(".Tests.csproj")
                            for p in d["projects"]),
                        "в комбинированном режиме не-тестовые проекты пропали")


if __name__ == "__main__":
    unittest.main(verbosity=2)
