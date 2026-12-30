import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../copywriting-check.mjs', import.meta.url));
function run(input, ...args) {
  return spawnSync(process.execPath, [cli, ...args], { input, encoding: 'utf8' });
}
function check(input) {
  const result = run(input, '-');
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).warnings;
}

test('reports a repeated lead while keeping the location of its heading', () => {
  const warnings = check('## 予約の変更\r\n\r\n**予約の変更**ができます。変更は前日までです。');
  assert.equal(warnings.length, 1);
  assert.deepEqual([warnings[0].rule, warnings[0].line, warnings[0].related], ['heading-echo', 3, 1]);
});
test('leaves useful qualifications and simple labels alone', () => {
  assert.deepEqual(check('## 料金\n### 登録料0円\n月額利用料は別途必要です。\n## 対応地域\n東京・大阪'), []);
});
test('notes common formulas without failing the draft', () => {
  const hits = check('## 仕事を、もっと自由に。\n初めての方にも、毎日使う方にも。\n探す。選ぶ。使う。');
  assert.deepEqual(hits.map(w => w.rule), ['generic-promise','headline-pause','audience-sweep','dramatic-fragments']);
});
test('counts neighboring headings across paragraphs and resets for a new parent', () => {
  const hits = check('## 使い方\n### 検索する\n条件を入力\n### 予約する\n### 登録する\n## 料金\n### 変更する');
  assert.deepEqual(hits.map(w => [w.rule, w.line]), [['parallel-endings',5]]);
});
test('skips fenced examples and accepts links, punctuation and English', () => {
  const hits = check('~~~md\n## Game-changing\n~~~\n[Choose a plan](#plans)\nChoose a plan.\nWhether you are new or a pro');
  assert.deepEqual(hits.map(w => w.rule), ['adjacent-repeat','audience-sweep']);
});
test('rejects missing inputs, code alone and unextracted HTML', () => {
  for (const input of ['', '   ', '~~~\nx\n~~~', '<h3>Example</h3>']) assert.equal(run(input, '-').status, 2);
  assert.equal(run('', '/nonexistent/file.md').status, 2);
  assert.equal(run('').status, 2);
});
test('catches a Japanese echo across an inserted object but not a related condition', () => {
  const hits = check('## 日時を指定して予約\n乗りたい日時を指定して座席を予約できます。\n予約を変更できるのは前日までです。');
  assert.deepEqual(hits.map(w => [w.rule, w.line]), [['heading-echo',2]]);
});
test('flags dense display copy without penalizing a short title or regular prose', () => {
  const issues = check([
    '## 仕様書は白紙で構いません。無料で相談できます',
    '### 毎週の試作で進み具合を確かめ、市場に合わせて方針を変更',
    '## 営業時間',
    '来店前にご予約ください。受付後に確認のメールをお送りします。',
    '## Our lead designer reviews the first sketch with you',
    '## 「最初の一歩。」',
  ].join('\n'));
  assert.deepEqual(issues.filter(x => x.rule === 'dense-heading').map(x => x.line), [1, 2]);
});
test('counts visible Japanese characters without markup or comparison labels', () => {
  const lines = ['## [**' + '字'.repeat(26) + '**](#title)', '### ' + '字'.repeat(20),
    '1. ' + '字'.repeat(24), '2. ' + '字'.repeat(25), '- BEFORE: ' + '字'.repeat(28),
    '変更後：' + '字'.repeat(29), '- ' + '長'.repeat(41), '## ' + '字'.repeat(27)];
  const warnings = check(lines.join('\n')).filter(x => /^(long-|dense-)/.test(x.rule));
  assert.deepEqual(warnings.map(x => [x.rule, x.line]),
    [['long-step', 4], ['long-comparison', 6], ['dense-heading', 8]]);
});
test('reviews comparison labels in Japanese without treating ordinary sentences as labels', () => {
  const hits = check(['現状：' + '字'.repeat(29), '刷新後：' + '字'.repeat(28),
    '刷新後は' + '語'.repeat(32), '刷新後：' + '語'.repeat(29)].join('\n'));
  assert.deepEqual(hits.filter(x => x.rule === 'long-comparison').map(x => x.line), [1, 4]);
});
test('links repeated two-part titles once per page across labels and intervening sections', () => {
  const hits = check([
    '# [**光を、着替える。**](#top)', '本文', '### 玄関を、照らす。', '## 商品一覧',
    '## 雨の日も、軽やかに。', '## 書斎を、彩る。', '# 別のページ',
    '## 港から、街へ。', '## 暮らしに、余白を。',
  ].join('\r\n'));
  assert.deepEqual(hits.filter(x => x.rule === 'repeated-headline-pause')
    .map(x => [x.line, x.related]), [[5, 1], [9, 8]]);
  assert.equal(hits.filter(x => x.line === 5).length, 1);
  assert.ok(hits.some(x => x.line === 1 && x.rule === 'headline-pause'));
});
test('does not group separate pages, fenced examples, body text or small labels', () => {
  const hits = check('# 街を、歩こう。\n背中を、押す。\n### 海を、渡ろう。\n~~~\n## 糸を、紡ぐ。\n~~~\n# 旅を、続けよう。');
  assert.deepEqual(hits.map(x => x.rule), ['headline-pause','headline-pause','headline-pause']);
});
test('leaves lists and practical conditions alone when checking Japanese pauses', () => {
  const hits = check([
    '## 午前中に注文すると、翌日発送', '## 申し込みのあと、確認メールが届きます',
    '## 紙、布、木から選べます', '## ご利用には、会員登録が必要です',
    '## 予約してから、店頭で支払う', '## 予約を変更する場合、前日までにご連絡ください',
  ].join('\n'));
  assert.deepEqual(hits.filter(x => x.rule.includes('pause')), []);
});
test('does not flag a single concessive heading but can identify the same rhythm twice', () => {
  assert.deepEqual(check('# 圏外でも、記録は止まらない。'), []);
  const hits = check('# 圏外でも、記録は止まらない。\n## 雨の日も、普段どおり。');
  assert.deepEqual(hits.map(x => [x.rule, x.line, x.related]), [['repeated-headline-pause', 2, 1]]);
});
test('keeps other repetition checks within the same page as the pause check', () => {
  assert.deepEqual(check('# 利用する\n# 利用する\n# 注文する'), []);
  assert.deepEqual(check('## 受付時間\n受付時間').map(w => w.rule), ['adjacent-repeat']);
});

test('reviews three-part claims in display headings, including mixed separators', () => {
  const hits = check([
    '# [設計と検証、量産を直接担う](#work)',
    '## 企画・設計・製造を本人が直接手がける',
    '## 調査、企画、開発を一貫して担当します。',
    '# 施工・設計・監理を手掛ける',
  ].join('\n'));
  assert.deepEqual(hits.filter(h => h.rule === 'headline-inventory').map(h => h.line), [1, 2, 3, 4]);
});
test('leaves navigation, two-item claims, sentences and process steps alone', () => {
  const hits = check([
    '# 設計と施工を担う', '## 調査・企画・開発', '### 企画・制作・運営を担当',
    '設計・施工・管理を担当します。', '## 一人ひとりの設計、施工を担当',
    '## 紙、木、金属を選べます', '## 事業計画と図面を一緒に読む',
  ].join('\n'));
  assert.deepEqual(hits, []);
});
test('recognizes a stacked biography in a title or its lead and leaves normal credits alone', () => {
  const hits = check([
    '# 設計室', '', '設計者であり現場にも立つ代表・山田花子',
    '## 大工でもある代表取締役 山田 太郎', '代表社員 山田花子',
    '## 代表・山田花子', '設計者であり現場にも立つ代表・山田花子の紹介です。',
    '### 執筆者', '設計者であり現場にも立つ代表・山田花子',
  ].join('\n'));
  assert.deepEqual(hits.map(h => [h.rule, h.line]), [['stacked-bio', 3], ['stacked-bio', 4]]);
});
test('flags parenthesized month snapshots attached to counts, with the copy intact', () => {
  const copy = '公開レポート８１本（２０２６年１２月時点）';
  const hits = check([copy, '事例 1,230 件 (2025年5月現在) を掲載', '提携先30社（2024年3月末時点）'].join('\n'));
  assert.deepEqual(hits.map(h => [h.rule, h.line]), [['count-as-of', 1], ['count-as-of', 2], ['count-as-of', 3]]);
  assert.equal(hits[0].text, copy);
});
test('does not flag publication dates, effective prices, measurement periods or fenced notes', () => {
  assert.deepEqual(check([
    '2026.12.17 記事を公開', '月額3万円（2026年12月現在）', '2026年12月1日から適用',
    '2025年度の納期遵守率95%（対象100件）', '2025年に本店で受け付けた500件',
    'ニュース（2026年12月号）', '~~~', '# 調査・設計・施工を担当', '記事10本（2026年12月時点）', '~~~',
  ].join('\n')), []);
});
test('flags production instructions leaked into Japanese and English display text', () => {
  const lines = [
    '## キャッチなし（ロゴのみ）', '本文なし', '言葉の役割：案内見出し',
    'Copy role: Persuasive heading', 'No tagline (film only)', 'No body text',
  ];
  assert.deepEqual(check(lines.join('\n')).map(w => [w.rule, w.line]),
    lines.map((_, i) => ['handoff-marker', i + 1]));
});
test('accepts chapter labels, factual profiles and immediate sales terms together', () => {
  assert.deepEqual(check([
    '# 家具工房', '## 代表者紹介', '店の搬入口に合わせ、棚を二つに分けて設計しました。',
    '## 作品', '飾り棚', '## 料金', '相談料0円', '現地調査は別料金です。',
    '## Products', 'Bowl', '## Copy roles for designers', '本文なしで送信できます。',
    'No tagline is required for submissions.', '~~~', 'キャッチなし', '~~~',
  ].join('\n')), []);
});

test('flags private notes that leaked into a visible draft after concept selection', () => {
  const input = [
    '## 素材メモ（非掲載）', '### Material notes (not for display)',
    '**ディレクターへの連絡（非掲載）**', 'For the director only',
    '# 素材メモ（非掲載・全案共通）', '## Material notes (not for display, shared)',
    '## 素材メモ', '## Material notes', '### For the director only at this performance',
    '```', '素材メモ（非掲載）', '```',
  ];
  assert.deepEqual(check(input.join('\n')).map(w => [w.rule, w.line]),
    [1, 2, 3, 4, 5, 6].map(line => ['handoff-marker', line]));
});

test('catches pass-one filenames and shot notes only as standalone production markers', () => {
  const input = [
    '# COPY-pass1-A.md', 'COPY-pass1-B.md', 'COPY-pass1-C.md',
    '## 演出メモ（非掲載）', '**Shot notes (not for display)**',
    '演出メモ', 'Shot notes', 'Open COPY-pass1-A.md to view the draft.',
    'COPY-pass1-A.md.bak', '## Shot notes from the stage',
  ];
  assert.deepEqual(check(input.join('\n')).map(w => [w.rule, w.line]),
    [1, 2, 3, 4, 5].map(line => ['handoff-marker', line]));
});

test('accepts a standalone English brand line followed by Japanese work and a qualified count', () => {
  assert.deepEqual(check([
    '# Type for Timetables', '## 制作事例', '駅の発車案内',
    '2025年の掲出箇所　970か所', '同年、全国約1,000か所で使われました。',
  ].join('\n')), []);
});

test('flags an explanatory summary lead under a navigation heading while sparing standalone English navigation labels', () => {
  assert.deepEqual(check([
    '# Still Architecture',
    '## Services',
    '### 基幹システムの再設計',
    '## Open Source',
    '- landing-humanizer（公開準備中）',
  ].join('\n')), []);
  const hits = check([
    '## 取り組み',
    '代表自身が判断から実装まで一気通貫で引き受ける3つの領域。',
    '### 基幹システムの再設計',
  ].join('\n'));
  assert.deepEqual(hits.map(h => [h.rule, h.line, h.related]), [['navigation-lead', 2, 1]]);
});

test('flags unsolicited invitation blurbs under Contact and Japanese inquiry headings while sparing direct links and concrete terms', () => {
  const hits = check([
    '# Studio Example',
    '## Contact',
    '技術顧問、開発再建、個別講座についてご相談を受け付けています。',
    '[お問い合わせへ](#contact)',
    '## Inquiries',
    'We welcome inquiries about technical advisory and system turnaround.',
    '## Get in Touch',
    'Feel free to get in touch about upcoming projects.',
    '## お問い合わせ',
    'お気軽にお問い合わせください。',
    '## ご相談',
    '制作や設計に関するご相談を承っております。',
    '## ご依頼の入口',
    '新規開発や技術顧問のご相談を受け付けています。',
  ].join('\n'));
  assert.deepEqual(
    hits.map(h => [h.rule, h.line, h.related]),
    [
      ['navigation-lead', 3, 2],
      ['navigation-lead', 6, 5],
      ['navigation-lead', 8, 7],
      ['navigation-lead', 10, 9],
      ['navigation-lead', 12, 11],
      ['navigation-lead', 14, 13],
    ],
  );
  assert.deepEqual(check([
    '# Studio Example',
    '## Contact',
    '[お問い合わせへ](#contact)',
    '## ご相談',
    '図面がなくても相談できます。',
    '## お問い合わせ',
    '初回相談30分・無料（オンライン）',
  ].join('\n')), []);
});

test('flags button and CTA labels stuffed with parenthetical remaining counts while sparing plain action labels', () => {
  const hits = check([
    '## 導入事例',
    '[さらに表示（残り 64 件）]',
    '[さらに表示（残り 48 件）](#more)',
    'さらに表示（残り…件）',
    'もっと見る (残り12件)',
    'Load more (64 remaining)',
  ].join('\n'));
  assert.deepEqual(
    hits.map(h => [h.rule, h.line]),
    [
      ['button-remaining-count', 2],
      ['button-remaining-count', 3],
      ['button-remaining-count', 4],
      ['button-remaining-count', 5],
      ['button-remaining-count', 6],
    ],
  );
  assert.deepEqual(check([
    '## 導入事例',
    '[さらに表示](#more)',
    '## お知らせ',
    'さらに表示',
    '在庫（残り3点）は店頭で当日受け取れます。',
  ].join('\n')), []);
});

test('flags duplicate-metric-lead above bullet and definition metric lists in the same chapter without flagging distinct context', () => {
  const hits = check([
    '## 導入効果',
    '確認工数を1/3、差し戻しを1/2に抑え、年間970件を処理しています。',
    '- 確認工数：1/3',
    '- 差し戻し：1/2',
    '- 年間処理件数：970件',
    '## 運用実績',
    '審査時間を1/3、再提出率を1/2に短縮しました。',
    '審査時間',
    ': 1/3',
    '再提出率',
    ': 1/2',
    '## 制作実績',
    '全国970か所で稼働し、稼働率99.8%を維持しています。',
    '掲出箇所',
    '970か所',
    '稼働率',
    '99.8%',
  ].join('\n'));
  assert.deepEqual(
    hits.filter(h => h.rule === 'duplicate-metric-lead').map(h => h.line),
    [2, 7, 13],
  );
  assert.deepEqual(check([
    '## 導入効果',
    '2025年4月から全拠点で本稼働しています。',
    '- 確認工数：1/3',
    '- 差し戻し：1/2',
    '## 別の章',
    '年間970件の審査を3名で担当しています。',
    '### 内訳',
    '- 確認工数：1/3',
    '- 年間審査：970件',
  ].join('\n')), []);
});

test('flags gratuitous zero-padded 01/02/03 numbering on non-procedural unordered lists and sibling subheadings', () => {
  const hits = check([
    '# Company',
    '## 専門分野',
    '- 01 CTO・技術顧問',
    '- 02 AI駆動開発の設計と導入',
    '- 03 プロダクト再設計',
    '## Investment',
    '* **01** シード期の技術投資',
    '* **02** 共同創業型ハンズオン',
    '* **03** 技術デューデリジェンス',
    '## Practice',
    '### 01. CTO・技術顧問',
    '経営と開発の意思決定を支援します。',
    '### 02. AI駆動開発',
    '設計から運用まで伴走します。',
    '### 03. 技術DD',
    '投資判断の技術評価を担います。',
  ].join('\n'));
  assert.deepEqual(
    hits.filter(h => h.rule === 'gratuitous-index-numbering').map(h => [h.line, h.related]),
    [
      [3, 2],
      [7, 6],
      [11, 10],
    ],
  );
});

test('exempts procedural step sections, ordered Markdown lists, dates/times and fenced blocks from gratuitous-index-numbering', () => {
  assert.deepEqual(check([
    '# Service',
    '## 導入の流れ',
    '### 01 ヒアリング',
    '現状の課題を確認します。',
    '### 02 試作と検証',
    '実画面で確かめます。',
    '### 03 本番移行',
    '運用チームへ引き継ぎます。',
    '## How It Works',
    '- 01 Share your repository',
    '- 02 Review the audit plan',
    '- 03 Ship the fixes',
    '## ご利用手順',
    '1. フォームから申し込む',
    '2. 日程を確定する',
    '3. 当日オンラインで相談する',
    '## 専門分野',
    '1. CTO・技術顧問',
    '2. AI駆動開発',
    '3. 技術DD',
    '## 更新履歴',
    '- 01月 会社設立',
    '- 02月 サービス公開',
    '- 03月 導入10社突破',
    '## 受付時間',
    '- 09:00 午前の部',
    '- 01:00 午後の部',
    '- 05:00 夕方の部',
    '```md',
    '## 専門分野',
    '- 01 CTO・技術顧問',
    '- 02 AI駆動開発',
    '- 03 技術DD',
    '```',
  ].join('\n')), []);
});

test('flags an opening # (h1) in-page #anchor table of contents while sparing hero CTAs, external links, later chapters and fences', () => {
  const hits = check([
    '# Company',
    '- [Overview](#overview)',
    '- [Career](#career)',
    '- [Practice](#practice)',
    '## Overview',
    '技術と経営の意思決定を支援します。',
    '# Investment',
    '[Focus](#focus) / [Criteria](#criteria) / [Contact](#contact)',
    '## Focus',
    'シード期の技術チームに投資します。',
  ].join('\n'));
  assert.deepEqual(
    hits.filter(h => h.rule === 'opening-anchor-toc').map(h => [h.line, h.related]),
    [
      [2, 1],
      [8, 7],
    ],
  );

  const combined = check([
    '# 会社情報',
    '- [01 会社概要](#overview)',
    '- [02 代表経歴](#career)',
    '- [03 専門分野](#practice)',
    '## 会社概要',
    '東京都渋谷区',
  ].join('\n'));
  assert.deepEqual(
    combined.map(h => [h.rule, h.line, h.related]),
    [
      ['opening-anchor-toc', 2, 1],
      ['gratuitous-index-numbering', 2, 1],
    ],
  );

  assert.deepEqual(check([
    '# Company',
    '経営と開発の意思決定を支援します。',
    '[お問い合わせ](#contact)',
    '[料金を見る](#pricing)',
    '[GitHub](https://github.com/example)',
    '## Practice',
    '- [CTO・技術顧問](#advisory)',
    '- [AI駆動開発](#ai-dev)',
    '- [技術DD](#tech-dd)',
    '```md',
    '# Ignored',
    '- [A](#a)',
    '- [B](#b)',
    '- [C](#c)',
    '```',
  ].join('\n')), []);
});

test('flags hero-reassurance-clutter in the opening # (h1) hero section while sparing clean heroes and pricing sections below ##', () => {
  const hits = check([
    '# 公開ドメインのセキュリティ診断',
    'ドメイン名を入力するとTLSとDNSの設定を確認します。',
    '[診断する](#diagnose)',
    '登録不要・受動確認のみ・結果非保存 · [確認範囲と安全性](#safety)',
    '# クラウド在庫管理',
    '[無料で試す](/signup)',
    'クレカ不要・無料・最短3分',
    '# WebScan',
    'No credit card · No signup · Not stored',
    '# QuickCheck',
    'アカウント不要、カード登録不要ですぐに始められます。',
    '# Passive Inspector',
    '結果非保存 [確認範囲と安全性](#scope)',
  ].join('\n'));
  assert.deepEqual(
    hits.filter(h => h.rule === 'hero-reassurance-clutter').map(h => [h.line, h.related]),
    [
      [4, 1],
      [7, 5],
      [9, 8],
      [11, 10],
      [13, 12],
    ],
  );
  for (const h of hits.filter(x => x.rule === 'hero-reassurance-clutter')) {
    assert.match(h.message, /empty air/i);
  }

  assert.deepEqual(check([
    '# 公開ドメインのセキュリティ診断',
    '公開されているSSL/TLSとDNSの設定を点検します。',
    '[診断する](#diagnose)',
    '## 料金と契約条件',
    '初期費用0円・クレジットカード登録不要・営業電話なし',
    'No credit card · No signup required for the sandbox plan.',
    '```md',
    '# Ignored Hero',
    '登録不要・受動確認のみ・結果非保存',
    '```',
  ].join('\n')), []);
});

test('flags cya-implementation-disclaimer in LP drafts while exempting dedicated privacy/terms pages and fenced blocks', () => {
  const hits = check([
    '# 公開ドメインのセキュリティ診断',
    '## 安全性について',
    'DNS照会、TLS接続、決められたパスへのGETで確認します。',
    '回数制限のため、接続元IPに基づく識別子、対象ドメイン、アクセス時刻をインスタンスのメモリ内で管理します。',
    '※ログインの試行やサーバーへ負荷のかかるスキャンはいたしません。',
    'TLS接続とHTTP GETリクエストのみで外部公開設定を点検します。',
    '# Domain Check',
    'For rate-limiting, a source IP identifier and timestamp are kept in instance memory.',
    'Checks use DNS lookups and TLS handshakes with HTTP GET requests only.',
  ].join('\n'));
  assert.deepEqual(
    hits.filter(h => h.rule === 'cya-implementation-disclaimer').map(h => h.line),
    [3, 4, 5, 6, 8, 9],
  );
  for (const h of hits.filter(x => x.rule === 'cya-implementation-disclaimer')) {
    assert.match(h.message, /\/privacy/);
  }

  assert.deepEqual(check([
    '# プライバシーポリシー',
    '## アクセスログと制限',
    '回数制限のため、接続元IPアドレスと識別子をメモリ内で管理します。',
    '# 利用規約',
    '悪用防止のため、接続元IPを記録します。',
    '# Privacy Policy',
    'For rate-limiting, source IP identifiers are retained in instance memory.',
    '# Terms of Service',
    'For abuse prevention, client IP addresses are logged.',
    '# 公開ドメインのセキュリティ診断',
    '## 診断項目',
    'SPF、DKIM、DMARCの設定不備とTLS証明書の有効期限を確認します。',
    '```md',
    '回数制限のため、接続元IPに基づく識別子をメモリ内で管理します。',
    '```',
  ].join('\n')), []);
});

test('flags coined-or-meta-heading on #, ##, and ### headings without flagging concise noun labels or body prose', () => {
  const hits = check([
    '# ドメインのセキュリティをスコア化する',
    '## 無料診断で確認する範囲',
    '## 公開設定の先にあるリスクまで診断する',
    '### 外部からの自動スコア',
    '## 業務知識を言語化する',
    '### 本ツールで確認できる項目',
  ].join('\n'));
  assert.deepEqual(
    hits.filter(h => h.rule === 'coined-or-meta-heading').map(h => h.line),
    [1, 2, 3, 4, 5, 6],
  );

  assert.deepEqual(check([
    '# 公開ドメインのセキュリティ診断',
    '## 診断項目',
    '診断結果をもとに優先課題を言語化する支援も行います。',
    '## 構造化データの出力',
    'JSON形式で結果を書き出せます。',
    '#### 補足診断で確認する範囲',
    '```md',
    '## 無料診断で確認する範囲',
    '```',
  ].join('\n')), []);
});

test('flags abstract-pain-inventory when a ## section stacks >= 3 abstract inability/lack items in Japanese or English', () => {
  const jpBullets = check([
    '# 基幹システム刷新支援',
    '## ご相談の多い場面',
    '- 開発会社の提案や見積もりが妥当か、社内で判断できない',
    '- AI開発ツールを試したいが、権限設計やセキュリティ境界を見極める人がいない',
    '- リリース遅延や品質問題が続く案件を立て直したい',
    '- 外注依存から段階的に内製化したいが、採用要件も移行手順も描けない',
    '- 既存ベンダーへの懸念があるなか、第三者視点を出せる技術判断者がいない',
  ].join('\n'));
  assert.deepEqual(
    jpBullets.filter(h => h.rule === 'abstract-pain-inventory').map(h => [h.line, h.related]),
    [[3, 2]],
  );
  assert.match(jpBullets.find(h => h.rule === 'abstract-pain-inventory').message, /U16\/U17/);

  const jpLabeledSubsections = check([
    '# 設計監査サービス',
    '## 技術顧問を呼ぶ場面',
    '### 外注見積もりの稟議前',
    '- 状況：外注先から数千万円規模の見積書と構成案が届いたが、妥当性を社内で精査できない',
    '- 初動：見積明細と構成図を点検し、過剰設計と交渉論点を整理',
    '### 停滞案件の継続判断',
    '- 状況：遅延と障害が続き、現行コードを直すか作り直すかの経営判断が下せない',
    '- 初動：履歴と依存関係を診断し、最短で動く再設計案を提示',
    '### 開発プロセスの見直し',
    '- 状況：AI支援ツールを現場へ入れたが、レビュー基準や評価軸が定まらない',
    '- 初動：自動検証と相互レビューの運用手順を整備',
    '### 老朽システムの内製化',
    '- 状況：長年の外注システムを社内に戻したいが、業務を止めない移行手順が描けない',
    '- 初動：依存関係を棚卸しし、90日の段階移行計画を設計',
  ].join('\n'));
  assert.deepEqual(
    jpLabeledSubsections.filter(h => h.rule === 'abstract-pain-inventory').map(h => [h.line, h.related]),
    [[4, 2]],
  );

  const enBullets = check([
    '# Architecture Advisory',
    '## When teams bring us in',
    '- Vendor quotes arrived last week, but leadership cannot judge whether the scope is padded',
    '- Engineers started piloting coding agents, yet there is no one in-house to set security boundaries',
    '- Milestones keep slipping and the board is unsure whether to replace the agency',
  ].join('\n'));
  assert.deepEqual(
    enBullets.filter(h => h.rule === 'abstract-pain-inventory').map(h => [h.line, h.related]),
    [[3, 2]],
  );
});

test('spares concrete desk-artifact triggers, <= 2 negative lines, policy exclusions, FAQs and comparison tables from abstract-pain-inventory', () => {
  assert.deepEqual(check([
    '# 設計監査サービス',
    '## 支援が始まる場面',
    '- 5,000万円の再構築見積書と構成図を前に、現行コードの継続可否を5営業日で監査',
    '- 再見積もり前の構成図と3社比較表を5営業日で返却',
    '- 週2回のPRレビューと本番障害の一次切り分けを直接担当',
    '## 2件のみの背景整理',
    '- 見積もりの妥当性を社内で判断できない',
    '- 移行手順を単独では描けない',
    '## 対応範囲と条件',
    '- 対象外：ハードウェア保守と24時間有人監視は対応できません',
    '- ※ 契約前の実コード監査はお受けできません',
    '- 当日キャンセルの返金はできません',
    '## よくある質問',
    '- 仕様書がない状態でも判断できない箇所から整理します',
    '- 専任担当がいないチームでも週次レビューから始められます',
    '- 評価軸が定まらない段階でも現状診断のみ依頼できます',
    '## Shipping & Returns',
    '- Opened consumables cannot be returned after delivery.',
    '- Promotional codes cannot be combined with volume discounts.',
    '- Same-day orders cannot be canceled once packed.',
    '## プラン比較',
    '| 項目 | 社内単独 | 監査プラン |',
    '| --- | --- | --- |',
    '| 見積精査 | 判断できない | 5営業日で監査 |',
    '| 境界設計 | 人がいない | 権限表を作成 |',
    '| 移行計画 | 描けない | 90日計画を策定 |',
    '## 素材メモ（非掲載）',
    '- 見積もりが妥当か社内で判断できない',
    '- セキュリティ境界を見極める人がいない',
    '- 移行手順が描けない',
  ].join('\n')).filter(h => h.rule === 'abstract-pain-inventory'), []);
});

test('flags hero-four-tier-or-cta-echo on 4-tier B2B SaaS hero stacks and verbatim service-noun CTA echoes', () => {
  const fourTierExplicit = check([
    '# Services — 外部技術顧問',
    '経営視点の技術判断と実装を直接担う',
    '要件整理・案件再建・外注評価まで、経営経験を持つ現役エンジニアが現場で進めます。',
    '- 主ボタン：[相談する](/contact)',
    '- 補助導線：[料金の目安を見る](#pricing)',
    '## 料金',
    '月額30万円から',
  ].join('\n'));
  assert.deepEqual(
    fourTierExplicit.filter(h => h.rule === 'hero-four-tier-or-cta-echo').map(h => [h.line, h.related]),
    [[3, 1]],
  );
  assert.match(fourTierExplicit.find(h => h.rule === 'hero-four-tier-or-cta-echo').message, /2 text tiers/);

  const compoundTitleStack = check([
    '# 外部技術顧問 / 設計監査',
    '設計から実装再建、開発体制の構築まで',
    '[技術相談を依頼する](/contact)',
    '[料金を見る](#pricing)',
    '## 支援内容',
    '現行コードの監査と移行計画の策定',
  ].join('\n'));
  assert.deepEqual(
    compoundTitleStack.filter(h => h.rule === 'hero-four-tier-or-cta-echo').map(h => [h.line, h.related]),
    [[2, 1]],
  );

  const ctaEchoCases = check([
    '# 外部技術顧問 / 設計監査',
    '[外部技術顧問 / 設計監査を相談する](/contact)',
    '## 支援内容',
    '見積書と構成図を5営業日で点検します。',
    '# Technical Advisory & Audit',
    '[Request Technical Advisory Consultation](/contact)',
    '## Scope',
    'Architecture and vendor quote review.',
  ].join('\n'));
  assert.deepEqual(
    ctaEchoCases.filter(h => h.rule === 'hero-four-tier-or-cta-echo').map(h => [h.line, h.related]),
    [
      [2, 1],
      [6, 5],
    ],
  );
  for (const h of ctaEchoCases.filter(x => x.rule === 'hero-four-tier-or-cta-echo')) {
    assert.match(h.message, /short action verb/i);
  }
});

test('spares lean 1- to 2-tier heroes and crisp verb CTAs from hero-four-tier-or-cta-echo', () => {
  assert.deepEqual(check([
    '# 現行コードの継続可否を5営業日で監査',
    '[相談する](/contact)',
    '## 料金',
    '30万円（税別）',
    '# Technical Advisory',
    '5,000万円の再構築見積書と構成図を5営業日で点検します。',
    '[相談する](/contact)',
    '## Scope',
    '見積明細と設計書の第三者監査',
    '# 外部技術顧問 / 設計監査',
    '[相談する](/contact)',
    '[料金を見る](#pricing)',
    '## 実績',
    '基幹システム再設計',
    '# Chair repair workshop',
    '[Request a repair estimate](/contact)',
    '## Services',
    'Replacing upholstery and fixing loose joints.',
  ].join('\n')), []);
});
