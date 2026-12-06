---
name: geo-checker
description: |
  Check whether an article draft answers its intended reader questions and observe
  which brands, domains, and articles a search-enabled AI cites for the exact same
  questions. Uses a standalone Python CLI with zero third-party dependencies.

  English triggers: "check GEO coverage", "review draft against reader questions", "observe AI citations", "run geo-checker", "check whether AI cites this article"
  日本語トリガー: 「GEO 原稿レビュー」「想定質問に答えているか確認」「AI 引用計測」「geo-checker を実行」「この記事が AI に引用されるか観測」
license: MIT
---

# geo-checker — Draft Answer Review and Live AI Citation Observation

Compare an article draft against its intended reader questions before publication (`review`) and observe whether a search-enabled AI cites the published article for those exact same questions (`observe`).

## Language Rules

1. **Auto-detect input language** → output explanations and summaries in the same language
2. Japanese input → Japanese explanations; keep JSON keys, CLI flags, and model identifiers unchanged
3. English input → English explanations
4. Explicit override takes priority (e.g., "in English", "日本語で")

The `review` command writes answers and gap descriptions in the language of each question.

## Execution Flow

Keep the same canonical `article_url`, stable question `id`, and exact question `text` between `review` and `observe`. The caller owns publication status, scheduling, and storage.

Run the JSON CLI from any directory. It requires Python 3.9+ (standard library only) and `OPENAI_API_KEY` in the caller's environment. Resolve the script path relative to this `SKILL.md`:

```sh
python3 "$SKILL_DIR/scripts/geo_checker.py" review "$SKILL_DIR/examples/article.json"
python3 "$SKILL_DIR/scripts/geo_checker.py" observe - < "$SKILL_DIR/examples/article.json"
```

The [example input](examples/article.json) is fictional and contains fields for both modes. Replace it with your article data. Each question sends one OpenAI Responses API request. The default model is `gpt-6.1-terra`; pass `--model MODEL` to choose another compatible model. Only send material the caller intends to share with the provider.

## Review a Draft

Supply `article_url`, `questions` (each with a stable `id` and literal `text`), `draft` (article body text), and `sources` (an array of `{url, text}` excerpts).

- Open the primary sources referenced by the draft and supply passages relevant to numeric or comparative claims. Pass `[]` when no source excerpts are available. The CLI sends the question, draft, and supplied excerpts directly to the model and never fetches arbitrary URLs.
- Inspect each question's `answer`, `coverage` (`complete`, `partial`, or `missing`), `draft_quotes`, `source_evidence`, `gaps`, and `unsupported_claims`.
- The CLI verifies that returned `draft_quotes` and `source_evidence` match verbatim paragraphs from the supplied material. Whether an excerpt actually substantiates a claim requires human or independent-reviewer judgment.
- When `unsupported_claims` fires on a real article, distinguish genuine unsupported assertions in the draft from claims whose primary source passage was not included in `sources`.

Illustrative partial finding:

```json
{
  "coverage": "partial",
  "answer": "Steep for 3 minutes.",
  "draft_quotes": ["Steep this tea for 3 minutes."],
  "gaps": ["It does not state when to remove the tea leaves."],
  "unsupported_claims": [],
  "source_evidence": [
    {"url": "https://example.org/instructions", "quote": "Steep the tea for 3 minutes."}
  ]
}
```

## Observe an AI Answer

Supply the same canonical `article_url` and `questions`, plus `domains` (lowercase ASCII hostnames including the article's domain) and `brands` (names and aliases).

- Each question is sent unchanged to OpenAI with web search required (`tool_choice: "required"`). Never append the brand name or article URL to the question text. Draft and source text stay out of observation requests.
- For localized measurements (such as Japanese queries), set the optional top-level field `"search_country": "JP"` (uppercase two-letter ISO country code). Observe passes it as `web_search.user_location` (`type: "approximate"`). Omitting it keeps the provider default (`US`). `review` ignores this field.
- Configure `brands` carefully to avoid false positives on shared names:
  - Give each unambiguous brand name its own entry (`{"name": "Example Tea"}`).
  - For a name shared with another organization or project, add `context` terms (`{"name": "ET", "context": ["tea", "brewing"]}`). At least one context term must appear in the same sentence to confirm the match. Unconfirmed matches still keep their excerpt for inspection.
  - Matching is literal and case-insensitive with ASCII word boundaries. A standalone domain-shaped brand name can count as a mention.
- `brand_mentioned` counts confirmed brand mentions in answer prose (excluding citation label text and unrelated URLs). `domain_cited` counts citation URLs on the listed hosts or their subdomains. `article_cited` compares cited URLs to `article_url`, ignoring fragments, `utm_*` parameters, hostname case, and default ports while keeping paths, trailing slashes, non-UTM query parameters, and schemes significant.
- Persist `citation_urls`, `brand_evidence`, `domain_evidence`, `article_evidence`, and the raw `answer` alongside each run. An API observation describes that single run, not exposure volume across consumer users.

## Consume the Result

`stdout` emits one JSON object containing `version: 1`, `mode`, `provider`, `article_url`, `questions`, and `summary`.

- Join review and observation rows by `article_url` and `question_id`.
- Every row records `question_sha256` (SHA-256 of UTF-8 question bytes), `measured_at` (UTC ISO 8601), `requested_model`, and `model` (the provider-returned model snapshot on success). Observation rows also record `search_country` and `search_country_source` (`explicit` or `provider_default`), even when a row fails.
- Compare time-series observations only when `search_country`, returned `model`, and `question_sha256` all match. Start a separate series whenever any measurement condition changes.
- With a valid answer and no article citation, `article_cited` is `false`. A failed row has `status: "failed"`, an error code, and no citation flags, and is excluded from the `article_citation_rate` denominator.

Example observation summary (1 cited, 1 uncited, 1 failed):

```json
{"valid": 2, "failed": 1, "article_citations": 1, "article_citation_rate": 0.5}
```

## Error Handling

| Exit Code | Meaning | Caller Action |
|---|---|---|
| `0` | All questions succeeded; JSON on `stdout` | Store rows and evaluate results |
| `1` | One or more questions failed; full JSON (including succeeded and failed rows) on `stdout` | Keep succeeded rows and retry only the failed subset if needed; do not treat failures as zero citations |
| `2` | Invalid input, configuration error, or missing `OPENAI_API_KEY`; diagnostic on `stderr` | Fix input schema or environment before retrying |

The CLI writes no history and sends no external notifications. Callers implementing recurring jobs should reuse already-succeeded rows on same-period retries while preserving their original `measured_at` timestamps.

## Usage Examples

```sh
# 1. Review a draft against reader questions and source excerpts
python3 "$SKILL_DIR/scripts/geo_checker.py" review path/to/review-input.json

# 2. Observe live AI citations via stdin with an explicit model
python3 "$SKILL_DIR/scripts/geo_checker.py" observe - --model gpt-6.1-terra < path/to/observe-input.json

# 3. Run the bundled unit tests
python3 -m unittest discover -s "$SKILL_DIR/tests" -v
```
