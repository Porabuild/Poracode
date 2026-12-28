"""Lock the renderer inventory and the compiler used for supplemental Lucide paths."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1] / "scripts"))
import icons


class LucideTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.compiler=icons.load_compiler()
        cls.table=icons.index_table()

    def test_smooth_quadratic_reflection_requires_a_quadratic_predecessor(self):
        parse=self.compiler["path_commands"]
        self.assertEqual(list(parse("M1 2 Q3 4 5 6 t4 4 T13 14")),[
            ("Q",(1+2j,3+4j,5+6j)),("Q",(5+6j,7+8j,9+10j)),("Q",(9+10j,11+12j,13+14j))])
        for path in ("L9 10","C1 2 3 4 9 10","M9 10"):
            with self.subTest(path=path):
                self.assertEqual(list(parse(f"M1 2 Q3 4 5 6 {path} T13 14"))[-1],
                                 ("Q",(9+10j,9+10j,13+14j)))

    def test_every_runtime_import_and_project_setting_has_current_geometry(self):
        data,paths,symbols,projects,overrides=self.table
        self.generated=icons.OUT.read_text()
        self.assertEqual(self.generated,icons.source(*self.table))
        self.assertTrue(set(data["requested"]) <= symbols.keys())
        self.assertGreaterEqual(len(data["ui"]),294)
        self.assertGreaterEqual(len(projects),313)
        self.assertEqual(icons.CATALOG.read_text(), icons.catalog(data))
        self.assertEqual(len(set(p["category"] for p in data["projects"])), 12)
        self.assertTrue(any("deploy" in p["keywords"] for p in data["projects"] if p["id"]=="rocket"))
        for project in data["projects"]:
            self.assertEqual(symbols[project["name"]],projects[project["id"]])
            self.assertIn('"lucide:'+project['id']+'"',self.generated)

        self.assertTrue(overrides.keys() <= paths.keys())
        self.assertTrue(all(paths.values()))
        for entry in data["entries"]:
            if entry["name"] in symbols:
                self.assertEqual(symbols[entry["name"]],symbols[entry["common"]])

    def test_aliases_share_streams_and_distinct_icons_are_preserved(self):
        _,_,symbols,_,_=self.table
        for first,second in (("FileEdit","FilePen"),("AlertCircle","CircleAlert"),
                             ("Home","House"),("SquareTerminal","TerminalSquare")):
            self.assertEqual(symbols[first],symbols[second])
        icons_used = ("QrCode PanelRightOpen PanelRightClose PanelsTopLeft AudioLines FileDiff "
                      "FileCode2 GitPullRequestClosed GitPullRequestDraft GitBranchPlus GitBranchMinus "
                      "MonitorSmartphone PinOff PowerOff SearchCode SquareArrowOutUpRight Webhook").split()
        self.assertEqual(len({symbols[name] for name in icons_used}),len(icons_used))

    def test_nonstandard_stroke_or_view_box_cannot_silently_render_as_lucide(self):
        svg='<svg viewBox="0 0 24 24" stroke-width="2"><path d="M5 5 L20 20"/></svg>'
        for invalid in (svg.replace("24","32"),svg.replace('width="2"','width="3"')):
            with self.assertRaises(ValueError):
                icons.compile_path(self.compiler,invalid)


if __name__=="__main__":
    unittest.main()
