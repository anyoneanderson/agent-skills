from hashlib import sha256
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import geo_checker as geo


def response(text, cited=None):
    annotations = []
    if cited:
        label = " [Example Tea]"
        annotations.append({"type": "url_citation", "url": cited,
                            "start_index": len(text), "end_index": len(text + label)})
        text += label
    return {"model": "test-model", "status": "completed", "output": [
        {"type": "web_search_call", "status": "completed"},
        {"type": "message", "content": [{"type": "output_text", "text": text,
                                         "annotations": annotations}]}]}


class GeoTest(unittest.TestCase):
    def setUp(self):
        self.data = json.loads((ROOT / "examples/article.json").read_text(encoding="utf-8"))
        self.data["questions"] = [{"id": str(i), "text": "How is tea prepared?"} for i in range(6)]

    def test_observations_and_denominator(self):
        replies = iter([response("Example Tea recommends steeping."),
                        response("Another method.", "https://www.example.org/other"),
                        response("この方法を参照。", self.data["article_url"] + "?utm_source=search#method"),
                        response("ET is a film."), response("ETの紅茶です。"), {"status": "incomplete"}])

        def send(payload):
            self.assertEqual(payload["input"], "How is tea prepared?")
            self.assertNotIn("example.org", json.dumps(payload))
            self.assertEqual(payload["tool_choice"], "required")
            return next(replies)

        result = geo.measure("observe", self.data, "test-model", send)
        self.assertEqual(result["summary"], {"valid": 5, "failed": 1, "article_citations": 1,
                                            "article_citation_rate": 0.2})
        rows = result["questions"]
        flags = [(r["result"]["brand_mentioned"], r["result"]["domain_cited"],
                  r["result"]["article_cited"]) for r in rows[:-1]]
        self.assertEqual(flags, [(True, False, False), (False, True, False), (False, True, True),
                                 (False, False, False), (True, False, False)])
        self.assertFalse(rows[3]["result"]["brand_evidence"][0]["confirmed"])
        self.assertNotIn("result", rows[-1])

    def test_measurement_conditions(self):
        q = {"id": "test", "text": " 読者の質問？ "}
        self.data["questions"] = [q]
        for country in ("JP", "CA", None):
            if country:
                self.data["search_country"] = country
            else:
                self.data.pop("search_country", None)
            requests = []
            def send(payload):
                requests.append(payload)
                return response("A result.")
            row = geo.measure("observe", self.data, "alias", send)["questions"][0]
            tool = {"type": "web_search"}
            if country:
                tool["user_location"] = {"type": "approximate", "country": country}
            self.assertEqual(requests[0]["tools"], [tool])
            self.assertEqual(requests[0]["input"], q["text"])
            self.assertEqual(row["search_country"], country or "US")
            self.assertEqual(row["search_country_source"], "explicit" if country else "provider_default")
            self.assertEqual(row["requested_model"], "alias")
            self.assertEqual(row["model"], "test-model")
            self.assertEqual(row["question_sha256"], sha256(q["text"].encode()).hexdigest())
        self.data["search_country"] = "JP"
        q["text"] += "追記"
        failed = geo.measure("observe", self.data, "alias", lambda _: {"status": "incomplete"})["questions"][0]
        self.assertNotEqual(failed["question_sha256"], row["question_sha256"])
        self.assertEqual(failed["search_country"], "JP")
        review = geo.request_for("review", self.data, q["text"], "alias")
        self.assertNotIn("tools", review)
        self.assertNotIn("search_country", json.loads(review["input"]))
        for value in [None, "", "Japan", "jp", 81]:
            self.data["search_country"] = value
            with self.assertRaises(ValueError):
                geo.validate(self.data, "observe")

    def test_final_answer_and_addresses(self):
        r = response("Email staff@example.com or visit example.com.")
        r["output"][-1]["phase"] = "final_answer"
        r["output"].insert(1, {"type": "message", "phase": "commentary", "content": [
            {"type": "output_text", "text": "I will research Example.", "annotations": []}]})
        self.data["brands"] = [{"name": "Example"}]
        row = geo.measure("observe", self.data, "model", lambda _: r)["questions"][0]
        self.assertFalse(row["result"]["brand_mentioned"])
        self.assertNotIn("research", row["result"]["answer"])
        row = geo.measure("observe", self.data, "model",
                          lambda _: response("詳細はhttps://example.com。Exampleを参照。"))["questions"][0]
        self.assertTrue(row["result"]["brand_mentioned"])
        self.data["brands"] = [{"name": "Example Tea"}, {"name": "Booking.com"}]
        for prose in ["https://example.org/teaでExample Teaが紹介された。", "Booking.comを使う。"]:
            row = geo.measure("observe", self.data, "model", lambda _: response(prose))["questions"][0]
            self.assertTrue(row["result"]["brand_mentioned"])
        row = geo.measure("observe", self.data, "model",
                          lambda _: response("Visit https://booking.com or mail x@booking.com."))["questions"][0]
        self.assertFalse(row["result"]["brand_mentioned"])

    def test_addresses_with_explicit_boundaries(self):
        self.data["brands"] = [{"name": "Example"}, {"name": "Booking.com"}]
        cases = ["[一覧](https://other.org/wiki/株式会社Example)",
                 "<https://other.org/wiki/株式会社Example>", "booking.com?utm_source=mail",
                 "booking.com#links", "booking.com:8080/"]
        for text in cases:
            with self.subTest(text=text):
                row = geo.measure("observe", self.data, "model", lambda _: response(text))["questions"][0]
                self.assertFalse(row["result"]["brand_mentioned"])

    def test_overlapping_citations_do_not_hide_prose(self):
        r = response("[1] Example Tea")
        part = r["output"][-1]["content"][0]
        annotation = {"type": "url_citation", "url": self.data["article_url"],
                      "start_index": 0, "end_index": 3}
        part["annotations"] = [annotation, dict(annotation, start_index=1)]
        row = geo.measure("observe", self.data, "model", lambda _: r)["questions"][0]
        self.assertTrue(row["result"]["brand_mentioned"])

    def test_invalid_review_output_is_a_failed_row(self):
        row = geo.measure("review", self.data, "model", lambda _: response("null"))["questions"][0]
        self.assertEqual(row["error"], "invalid_provider_output")

    def test_failed_search_is_not_zero(self):
        r = response("A plausible answer.")
        r["output"].pop(0)
        self.assertIsNone(geo.measure("observe", self.data, "model", lambda _: r)
                          ["summary"]["article_citation_rate"])

    def test_unusable_evidence_excluded(self):
        broken = response("Other source", "invalid URL")
        for err in (geo.MeasurementError("provider_http_429"), OSError()):
            def send(_):
                raise err
            row = geo.measure("observe", self.data, "model", send)["questions"][0]
            self.assertEqual(row["status"], "failed")
        stats = geo.measure("observe", self.data, "model", lambda _: broken)["summary"]
        self.assertEqual(stats["valid"], 0)
        self.assertIsNone(stats["article_citation_rate"])

    def test_link_identity(self):
        self.assertNotEqual(geo.url_key("https://example.org/a?id=2"), geo.url_key("https://example.org/a"))
        self.assertFalse(geo.owned("notexample.org", ["example.org"]))
        self.assertFalse(geo.owned("example.org.other.net", ["example.org"]))

    def test_partial_review_and_join(self):
        self.data["questions"] = self.data["questions"][:1]
        s = self.data["sources"][0]
        finding = {"coverage": "partial", "answer": "3分", "draft_quotes": [self.data["draft"]],
                   "unsupported_claims": [], "gaps": ["取り出すタイミングの説明がない"], "source_evidence": [{"url": s["url"], "quote": s["text"]}]}
        payload = dict(coverage="partial", answer="3分", draft_ids=["p1"],
                       gaps=finding["gaps"], unsupported_claims=[], source_ids=["s1p1"])

        def review():
            return geo.measure("review", self.data, "model", lambda _: response(json.dumps(payload)))
        row = review()["questions"][0]
        other = geo.measure("observe", self.data, "model", lambda _: response("Tea."))["questions"][0]
        self.assertEqual(row["question_id"], other["question_id"])
        self.assertEqual(row["result"], finding)
        payload.update(coverage="complete", gaps=[], source_ids=[], unsupported_claims=["3分の裏付けがない"])
        self.assertEqual(review()["questions"][0]["result"]["unsupported_claims"], payload["unsupported_claims"])
        payload["source_ids"] = ["unknown source"]
        self.assertEqual(review()["questions"][0]["status"], "failed")

    def test_unencodable_question_is_rejected_up_front(self):
        self.data["questions"][-1]["text"] = chr(0xD800)
        for mode in ("review", "observe"):
            with self.assertRaises(ValueError):
                geo.validate(self.data, mode)

    def test_validate_before_calling(self):
        geo.validate(self.data, "observe")
        geo.validate(self.data, "review")
        self.data["questions"][1]["id"] = self.data["questions"][0]["id"]
        with self.assertRaises(ValueError):
            geo.validate(self.data, "observe")


if __name__ == "__main__":
    unittest.main()
