import csv
import io
import unittest

from scripts import score_trials


HEADER = "client,version,condition,trial_id,route,correct\n"


def summarize(data):
    output = io.StringIO()
    score_trials.score(io.StringIO(HEADER + data), output)
    return list(csv.DictReader(io.StringIO(output.getvalue())))


class TrialTests(unittest.TestCase):
    def test_unknown_kept_in_denominator(self):
        row, = summarize(
            "Dot,v1,branded,a,mcp,1\n"
            "Dot,v1,branded,b,mcp,0\n"
            "Dot,v1,branded,c,unknown,1\n"
            "Dot,v1,branded,d,web,1\n"
        )
        self.assertEqual([row[k] for k in ("n", "unknown", "correct", "correct_mcp")],
                         ["4", "1", "3", "1"])
        self.assertEqual(row["mcp_rate"], "0.5000")
        self.assertEqual(row["correct_mcp_rate"], "0.2500")
        self.assertEqual((row["mcp_low95"], row["mcp_high95"]), ("0.1500", "0.8500"))
        self.assertNotIn("trial_id", row)

    def test_distinct_groups_and_extremes(self):
        rows = summarize(
            "Dot,v1,direct,a,mcp,1\n"
            "Dot,v2,direct,b,web,1\n"
            "Muse,v2,direct,c,unknown,0\n"
            "Muse,v2,negative,d,other,1\n"
        )
        self.assertEqual(len(rows), 4)
        self.assertEqual(rows[0]["correct_mcp_high95"], "1.0000")
        self.assertEqual(rows[1]["mcp_low95"], "0.0000")
        self.assertEqual(rows[2]["unknown"], "1")
        self.assertEqual(rows[3]["correct"], "1")

    def test_reject_malformed_trials(self):
        valid = "Dot,v1,unbranded,a,mcp,1\n"
        for bad in ("", valid * 2, valid.replace("mcp", "none"),
                    valid.replace("unbranded", "unknown"), valid[:-2] + "2",
                    valid[:-2], valid.strip() + ",extra", valid.replace(",a,", ",,")):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                summarize(bad)

    def test_reject_unexpected_columns(self):
        with self.assertRaises(ValueError):
            score_trials.score(io.StringIO(HEADER.strip() + ",prompt\n"), io.StringIO())


if __name__ == "__main__":
    unittest.main()
