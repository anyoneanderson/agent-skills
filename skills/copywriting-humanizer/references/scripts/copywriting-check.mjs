// Review visible Markdown or plain copy, one block per line. Never rewrite the input.
import { readFileSync } from 'node:fs';

const hints = [
  // Only whole production markers in extracted display text merit review.
  ['handoff-marker', /^(?:(?:言葉の役割\s*[:：]\s*)?(?:キャッチなし|案内見出し|訴求見出し)|本文なし|(?:copy role\s*[:：]\s*)?(?:no tagline|navigation heading|persuasive heading)|no body text)(?:\s*[（(][^）)\n]+[）)])?$/iu],
  ['handoff-marker', /^(?:(?:素材メモ|ディレクターへの連絡)\s*[（(]非掲載(?:[・、][^）)\n]+)?[）)]|material notes\s*\(not for display(?:, [^)\n]+)?\)|for the director only)$/iu],
  ['handoff-marker', /^(?:COPY-pass1-[ABC]\.md|演出メモ（非掲載）|shot notes \(not for display\))$/iu],
  ['generic-promise', /を、?もっと[^。！？\n]{1,14}に[。！!]?\s*$|(?:次世代の|圧倒的な|未来を切り拓く)|\b(?:next-generation|game-changing|unlock the power of)\b/iu],
  ['audience-sweep', /(?:方|人|者)にも、.{1,48}(?:方|人|者)にも|\bwhether you(?:'re| are)\b.{1,65}\bor\b/iu],
  ['dramatic-fragments', /^(?:[^。！？、]{1,8}。){3,}$|^(?:[a-z]{1,12}\.\s*){3,}$/iu],
  ['stock-question', /(?:お悩みではありませんか|お困りではありませんか)|\b(?:tired of|ready to transform)\b/iu],
];

function normalize(value) {
  return value.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, '');
}

// Japanese can insert a subject or object between otherwise identical phrases.
// Require several shared character pairs to avoid matching on a short noun alone.
function overlaps(heading, first) {
  if (first.startsWith(heading) && first.length - heading.length <= 10) return true;
  if (heading.length < 7 || heading.length > 60 || first.length > heading.length + 16 ||
      !/[ぁ-んァ-ヶ一-龯]/u.test(heading)) return false;
  const pairs = new Set(Array.from(heading.slice(1), (_, i) => heading.slice(i, i + 2)));
  const shared = [...pairs].filter(pair => first.includes(pair));
  return shared.length >= 5 && shared.length / pairs.size >= 0.8;
}

// Look for short rhetorical pauses. Lists and clauses of time or cause
// often need their comma even when the clause after it is short.
function hasHeadlinePause(copy) {
  const parts = copy.split('、');
  if (parts.length !== 2) return false;
  const [lead, tail] = parts.map(part => part.trim());
  return /^.{1,12}(?:を|で|に|へ|から|も)$/u.test(lead) &&
    !/(?:[てで]から|ので|ために|ときに|前に|後に|場合も)$/u.test(lead) &&
    /^[^。！？!?]{1,10}[。！？!?]?$/u.test(tail);
}

// Look for a list presented as the promise. A plain menu or a pair of
// capabilities is often useful. Split と only between likely noun characters.
function hasHeadlineInventory(text) {
  const claim = text.match(/^(.{1,60})を(?:本人が|自ら|直接|一貫して|まとめて){0,2}(?:担う|担います|手[が掛]け(?:る|ます)|担当(?:する|します)?)[。!！]?$/u);
  if (!claim) return false;
  const items = claim[1].split(/[・、,]|(?<=[\p{sc=Han}\p{sc=Katakana}A-Za-z0-9])と(?=[\p{sc=Han}\p{sc=Katakana}A-Za-z0-9])/u);
  return items.length >= 3 && items.every(item => /^[\p{sc=Han}\p{sc=Katakana}ーA-Za-z0-9]{1,16}$/u.test(item));
}

// A name or title by itself is a credit. Look for a second role attached
// to a byline, without treating a paragraph about the person as a byline.
function hasStackedBio(text) {
  return /^.{1,20}(?:であり|でもある|を兼ねる)[^。！？]{0,24}(?:代表(?:取締役|社員)?|社長|所長|院長|主宰|創業者)[・:]?[\p{sc=Han}々\p{sc=Katakana}ー]{2,12}$/u.test(text);
}

const NAV_SECTION_HEAD_RE = /^(?:services?|our services|works|selected works|projects|open source|oss|products|portfolio|取り組み|事業内容|サービス|提供サービス|支援事例|制作実績|公開oss|公開ツール)$/iu;
const NAV_SUMMARY_LEAD_RE = /(?:\d+\s*(?:つ|種|分野|領域|柱)の(?:領域|サービス|事業|柱|取り組み)[。.]?|(?:一覧|紹介|案内|サービス|取り組み)(?:です|します|いたします)[。.]?|(?:一気通貫|一貫)して(?:引き受ける|担う|手がける)[^。]{0,28}(?:領域|サービス|事業)[。.]?)$/u;
const CONTACT_NAV_HEAD_RE = /^(?:contact(?:\s+us)?|inquir(?:y|ies)|enquir(?:y|ies)|get\s+in\s+touch|お問い合わせ|お問合せ|ご相談|ご依頼の入口|お問い合わせ・ご相談|ご相談・お問い合わせ)$/iu;
const CONTACT_INVITATION_LEAD_RE = /(?:(?:ご?相談|お?問い合わせ|お?問合せ|ご?依頼|ご?連絡|案件)[^。！？\n]{0,28}(?:受け付けて(?:います|おります)|承って(?:います|おります)|承ります|お待ちして(?:います|おります))|(?:お気軽に|まずは|下記[^。！？\n]{0,14}(?:より|から)|フォーム(?:より|から))[^。！？\n]{0,24}(?:お?問い合わせ|お?問合せ|ご?相談|ご?連絡|お送り)ください|(?:ご相談|お問い合わせ|お問合せ|ご依頼)の?(?:窓口|入口)(?:です|となります))[。！!]?$|^(?:(?:we\s+)?(?:welcome|are\s+accepting|accept)\s+(?:inquiries|enquiries|consultations|requests|projects)\b|feel\s+free\s+to\s+(?:contact|reach\s+out|get\s+in\s+touch)\b|(?:reach\s+out|get\s+in\s+touch|contact\s+us)\s+(?:to\s+discuss|for|about|regarding|with)\b)[^.!\n]*[.!]?$/iu;

const REMAINING_PAREN_RE = /[（(]\s*(?:(?:残り|あと|他|ほか)\s*(?:[0-9０-９,]+|[…‥.]+|\{[^}]+\}|\$\{[^}]+\})?\s*(?:件|本|社|名|人|点|行|項目|記事|冊|か所|ヶ所|箇所)?|(?:(?:[0-9,]+|[…‥.]+|\{[^}]+\}|\$\{[^}]+\})\s+)?(?:more\s+)?(?:items?\s+|entries\s+|posts?\s+|results?\s+|rows?\s+)?(?:remaining|left)|remaining\s*[:：]?\s*(?:[0-9,]+|[…‥.]+|\{[^}]+\})?)\s*[)）]/iu;
const CTA_ACTION_HEAD_RE = /^(?:さらに(?:表示|読み込む|見る)(?:する)?|もっと(?:見る|表示|読む)|続きを(?:見る|表示|読む)|(?:すべて|全件|一覧)を?(?:表示|見る)|表示する|読み込む|(?:load|show|view|see|read)\s+more)\s*[（(]/iu;

function hasButtonRemainingCount(raw, copy) {
  const stripped = copy.replace(/^\[\s*|\s*\]$/gu, '').trim();
  if (!REMAINING_PAREN_RE.test(stripped) || /[。！？.!?]$/u.test(stripped)) return false;
  if (/^(?:[-*+]\s+)?\[[^\]]+\](?:\([^)]*\))?$/u.test(raw) && Array.from(stripped).length <= 36) return true;
  return CTA_ACTION_HEAD_RE.test(stripped) && /[)）]$/u.test(stripped);
}

const DATE_STRIP_RE = /(?:19|20)\d{2}(?:[./-]\d{1,2}(?:[./-]\d{1,2})?|年度|年(?:\s*\d{1,2}月(?:\s*\d{1,2}日)?)?)|\b\d{1,2}月\s*\d{1,2}日/gu;
const METRIC_TOKEN_RE = /\d+\s*\/\s*\d+|[¥￥$€]\s*\d[\d,]*(?:\.\d+)?|[+\-−±]?\d[\d,]*(?:\.\d+)?\s*(?:%|％|pt|ポイント|倍|割|(?:万|億|千)?(?:円|件|社|名|人|本|点|店舗|拠点|か所|ヶ所|箇所|台|枚|行|回|時間|分|秒|日|週間|か月|ヶ月|カ月|記事|冊))|\b\d[\d,]*(?:\.\d+)?\b/gu;

function extractMetrics(text) {
  const cleaned = text.normalize('NFKC').replace(DATE_STRIP_RE, ' ');
  const out = new Set();
  for (const m of cleaned.match(METRIC_TOKEN_RE) || []) {
    out.add(m.replace(/\s+/gu, '').replace(/^\+/u, ''));
  }
  return [...out];
}

const LIST_BULLET_RE = /^(?:[-*+] |\d+[.)] )/u;
const UNORDERED_BULLET_RE = /^[-*+]\s+/u;
const DEF_DD_RE = /^:\s+\S/u;
const KV_ROW_RE = /^[^。！？!?\n]{1,28}(?:[:：]\s*|\u3000+|\t+)\S/u;
const PROCEDURAL_HEADING_RE = /手順|流れ|フロー|ステップ|工程|フェーズ|進め方|スケジュール|タイムライン|アジェンダ|ロードマップ|ランキング|順位|\b(?:steps?|process|workflow|phases?|schedule|timeline|agenda|roadmap|how\s+it\s+works|ranking)\b/iu;
const IN_PAGE_ANCHOR_LINK_RE = /(?<!!)\[[^\]]+\]\(#[^)\s]+\)/gu;
const IN_PAGE_ANCHOR_TEST_RE = /(?<!!)\[[^\]]+\]\(#[^)\s]+\)/u;

const HERO_REASSURANCE_TOKEN_RE = /(?:クレジットカード(?:登録)?不要|クレカ(?:登録)?不要|カード(?:登録)?不要|アカウント(?:登録|作成)?不要|会員(?:登録)?不要|サインアップ不要|ログイン不要|登録不要|(?:診断)?結果(?:は)?非保存|データ(?:は)?非保存|(?:結果|データ|入力内容)(?:は|を)?保存(?:しません|いたしません|されません)|保存(?:しません|いたしません|されません)|受動(?:確認|診断|検査)のみ|営業(?:電話|メール|連絡)(?:は)?(?:なし|一切なし|ありません|いたしません|しません)|確認範囲と安全性|\bno\s+credit\s+card(?:\s+(?:required|needed))?\b|\bno\s+card\s+required\b|\bno\s+sign[-\s]?up(?:\s+(?:required|needed))?\b|\bno\s+registration(?:\s+(?:required|needed))?\b|\bno\s+account(?:\s+(?:required|needed))?\b|\bno\s+login(?:\s+(?:required|needed))?\b|\b(?:results?\s+(?:are\s+)?|data\s+(?:is\s+)?)?not\s+stored\b|\bnothing\s+(?:is\s+)?stored\b|\bnever\s+stored\b|\bpassive\s+(?:checks?|scans?)\s+only\b|\bno\s+sales\s+calls?\b)/giu;
const TECH_SLASH_STRIP_RE = /\b(?:ssl\/tls|tls\/ssl|http\/https|http\/[123]|tcp\/ip|ci\/cd|ui\/ux|i\/o|a\/b|24\/7)\b/giu;
const HERO_MICROCOPY_SEP_RE = /[・·•|/]/u;
const HERO_REASSURANCE_MESSAGE = 'Delete the reassurance microcopy strip beneath the hero input or primary CTA and leave clean empty air; place concrete pricing or contract terms in dedicated sections below ##.';

const LEGAL_DOC_TITLE_RE = /^(?:プライバシー\s*ポリシー|個人情報保護方針|個人情報の取(?:り)?扱い(?:について)?|(?:サービス)?利用規約|privacy\s+(?:policy|notice)|terms(?:\s+of\s+(?:service|use)|\s*(?:&|and)\s*conditions)?)(?:\s*(?:[|｜—–-]\s*.+|[（(][^）)]+[）)]))?$/iu;
const CYA_JP_PURPOSE_RE = /(?:回数制限|レート制限|レートリミット|(?:悪用|乱用|不正利用|連続実行)(?:の)?防止)のため/u;
const CYA_JP_PLUMBING_RE = /(?:接続元\s*IP|送信元\s*IP|IP\s*アドレス|識別子|メモリ内|オンメモリ|インスタンス|保持|管理|記録)/iu;
const CYA_EN_PURPOSE_RE = /\b(?:for|to\s+enforce)\s+(?:rate[-\s]?limit(?:ing|s)?|abuse\s+prevention|throttling)\b/iu;
const CYA_EN_PLUMBING_RE = /\b(?:source\s+ip|client\s+ip|ip\s+address(?:es)?|identifiers?|in[-\s]?memory|instance\s+memory|process\s+memory|retained|kept|stored|managed|logged|tracked)\b/iu;
const CYA_JP_PROTO_A_RE = /(?:DNS\s*照会|TLS\s*接続)/iu;
const CYA_JP_PROTO_B_RE = /(?:決められたパスへの\s*GET|既定(?:の)?パスへの\s*GET|公開パスへの\s*GET|HTTP[S]?\s*(?:の\s*)?(?:GET|HEAD)\s*リクエストのみ)/iu;
const CYA_EN_PROTO_A_RE = /\b(?:dns\s+lookups?|tls\s+(?:connections?|handshakes?))\b/iu;
const CYA_EN_PROTO_B_RE = /\b(?:http[s]?\s+(?:get|head)\s+requests?\s+only|get\s+requests?\s+to\s+(?:fixed|predefined|designated|well-known)\s+paths?)\b/iu;
const CYA_SCAN_CAVEAT_RE = /※?\s*ログイン(?:の)?試行やサーバー?(?:へ|に)負荷(?:のかかる|をかける)スキャンは(?:致しません|いたしません|行いません|実行しません)|\bwe\s+do\s+not\s+attempt\s+logins?\s+or\s+(?:run|perform)\s+high-load\s+scans?\b/iu;
const CYA_DISCLAIMER_MESSAGE = 'Delete the sweeping marketing over-claim and its backend CYA excuse from the LP; place data-handling specifics in /privacy if needed.';

const COINED_OR_META_HEADING_RE = /(?:(?:スコア|可視|最適|最大|言語|構造|抽象|仕組み)化(?:する|します)|の先にある(?:リスク|課題|価値|未来|世界|可能性)|(?:無料診断|診断|サービス|本ツール|ツール|プラン)で確認(?:する|できる)(?:範囲|項目|内容)|外部からの自動(?:スコア|評価|採点))/u;
const COINED_OR_META_HEADING_MESSAGE = 'Replace the AI-coined verbalization, spatial cliché, or administrative scope meta-heading with a direct noun label or concrete reader outcome.';

function isProceduralHeading(text) {
  return PROCEDURAL_HEADING_RE.test(text.normalize('NFKC'));
}

function extractZeroPaddedIndexPrefix(copy) {
  const text = copy.normalize('NFKC').trim();
  if (/^0\d(?:\s*(?:年|月|日|時|分|秒)(?=$|[\s\d年月日号末度頃、,。])|[:/.-]\d)/u.test(text)) {
    return undefined;
  }
  const match = /^(?:[\[(]\s*)?(0[1-9])(?:\s*[\])])?(?:(?:\s+|(?:\.(?!\d)|[):/|・—–-](?!\d))\s*)\S|[.:]?$)/u.exec(text);
  return match?.[1];
}

function findGratuitousIndexNumbering(blocks) {
  const flagged = new Map();
  const stack = [];
  const subheadingGroups = new Map();
  let bulletGroup = { parentNumber: undefined, procedural: false, items: [], prefixes: new Set() };
  let scopeCounter = 0;

  const flushGroup = (group) => {
    if (!group.procedural && group.prefixes.size >= 3 && group.items.length > 0) {
      const first = group.items[0];
      if (!flagged.has(first.number)) flagged.set(first.number, group.parentNumber);
    }
  };

  const activeProcedural = (maxDepth) => {
    let hasChapterOrDeeper = false;
    for (let d = 2; d <= maxDepth; d++) {
      if (stack[d]) {
        hasChapterOrDeeper = true;
        if (isProceduralHeading(stack[d].copy)) return true;
      }
    }
    if (!hasChapterOrDeeper && maxDepth >= 1 && stack[1] && isProceduralHeading(stack[1].copy)) {
      return true;
    }
    return false;
  };

  const nearestParent = (maxDepth) => {
    for (let d = maxDepth; d >= 1; d--) {
      if (stack[d]) return stack[d];
    }
    return undefined;
  };

  for (const b of blocks) {
    if (b.level) {
      const depth = b.level.length;
      flushGroup(bulletGroup);
      for (const [key, group] of subheadingGroups.entries()) {
        if (group.depth > depth) {
          flushGroup(group);
          subheadingGroups.delete(key);
        }
      }
      if (depth >= 3) {
        const parent = nearestParent(depth - 1);
        const parentScope = parent ? `${parent.number}:${parent.scopeId}` : 'root';
        const groupKey = `${parentScope}:${depth}`;
        let group = subheadingGroups.get(groupKey);
        if (!group) {
          group = {
            depth,
            parentNumber: parent?.number,
            procedural: activeProcedural(depth - 1),
            items: [],
            prefixes: new Set(),
          };
          subheadingGroups.set(groupKey, group);
        }
        const prefix = extractZeroPaddedIndexPrefix(b.copy);
        if (prefix) {
          group.items.push(b);
          group.prefixes.add(prefix);
        }
      }
      scopeCounter++;
      stack[depth] = { ...b, scopeId: scopeCounter };
      for (let d = depth + 1; d <= 6; d++) stack[d] = undefined;
      bulletGroup = {
        parentNumber: b.number,
        procedural: activeProcedural(depth),
        items: [],
        prefixes: new Set(),
      };
      continue;
    }

    if (UNORDERED_BULLET_RE.test(b.raw)) {
      const prefix = extractZeroPaddedIndexPrefix(b.copy);
      if (prefix) {
        bulletGroup.items.push(b);
        bulletGroup.prefixes.add(prefix);
      }
    }
  }

  flushGroup(bulletGroup);
  for (const group of subheadingGroups.values()) flushGroup(group);
  return flagged;
}

function findOpeningAnchorTocs(blocks) {
  const flagged = new Map();
  let currentH1;
  let inOpening = false;
  let anchorCount = 0;
  let firstAnchorBlock;

  const flushOpening = () => {
    if (inOpening && currentH1 && anchorCount >= 3 && firstAnchorBlock) {
      flagged.set(firstAnchorBlock.number, currentH1.number);
    }
    inOpening = false;
    anchorCount = 0;
    firstAnchorBlock = undefined;
  };

  for (const b of blocks) {
    if (b.level === '#') {
      flushOpening();
      currentH1 = b;
      inOpening = true;
      continue;
    }
    if (!inOpening) continue;
    if (b.level === '##') {
      flushOpening();
      continue;
    }
    const matches = b.raw.match(IN_PAGE_ANCHOR_LINK_RE);
    if (matches && matches.length > 0) {
      firstAnchorBlock ??= b;
      anchorCount += matches.length;
    }
  }
  flushOpening();
  return flagged;
}

function findHeroReassuranceClutter(blocks) {
  const flagged = new Map();
  let currentH1;
  let inOpening = false;

  for (const b of blocks) {
    if (b.level === '#') {
      currentH1 = b;
      inOpening = true;
      continue;
    }
    if (!inOpening) continue;
    if (b.level === '##') {
      inOpening = false;
      continue;
    }
    const normalized = b.copy.normalize('NFKC');
    const tokens = normalized.match(HERO_REASSURANCE_TOKEN_RE) || [];
    if (tokens.length === 0) continue;
    const withoutTechSlashes = normalized.replace(TECH_SLASH_STRIP_RE, ' ');
    const hasSeparator = HERO_MICROCOPY_SEP_RE.test(withoutTechSlashes);
    const hasAnchor = IN_PAGE_ANCHOR_TEST_RE.test(b.raw);
    if (tokens.length >= 2 || hasSeparator || hasAnchor) {
      flagged.set(b.number, currentH1.number);
    }
  }
  return flagged;
}

function hasCyaImplementationDisclaimer(copy) {
  const normalized = copy.normalize('NFKC');
  if (CYA_JP_PURPOSE_RE.test(normalized) && CYA_JP_PLUMBING_RE.test(normalized)) return true;
  if (CYA_EN_PURPOSE_RE.test(normalized) && CYA_EN_PLUMBING_RE.test(normalized)) return true;
  if (CYA_SCAN_CAVEAT_RE.test(normalized)) return true;
  for (const sentence of normalized.split(/(?<=[。！？!?])|\.(?=\s|$)/u)) {
    if (!sentence.trim()) continue;
    if (CYA_JP_PROTO_A_RE.test(sentence) && CYA_JP_PROTO_B_RE.test(sentence)) return true;
    if (CYA_EN_PROTO_A_RE.test(sentence) && CYA_EN_PROTO_B_RE.test(sentence)) return true;
  }
  return false;
}

function findDuplicateMetricLeads(blocks) {
  const flagged = new Set();
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.level || LIST_BULLET_RE.test(b.raw) || DEF_DD_RE.test(b.raw)) continue;
    const leadMetrics = extractMetrics(b.copy);
    if (leadMetrics.length < 2) continue;

    // Collect contiguous bullet or definition list blocks immediately below in the same chapter.
    const listBlocks = [];
    const next = blocks[i + 1];
    if (!next || next.level) continue;

    if (LIST_BULLET_RE.test(next.raw)) {
      for (let j = i + 1; j < blocks.length && !blocks[j].level && LIST_BULLET_RE.test(blocks[j].raw); j++) {
        listBlocks.push(blocks[j]);
      }
      if (listBlocks.length < 2) continue;
    } else if (KV_ROW_RE.test(next.raw) && !/[。！？]$/u.test(next.copy)) {
      for (let j = i + 1; j < blocks.length && !blocks[j].level && KV_ROW_RE.test(blocks[j].raw) && !/[。！？]$/u.test(blocks[j].copy); j++) {
        listBlocks.push(blocks[j]);
      }
      if (listBlocks.length < 2) continue;
    } else {
      // Markdown definition list (dt / `: dd`) or extracted <dl> pairs (short dt without metrics / short dd with metrics)
      let pairs = 0;
      for (let j = i + 1; j + 1 < blocks.length && !blocks[j].level && !blocks[j + 1].level; j += 2) {
        const dt = blocks[j];
        const dd = blocks[j + 1];
        const isMdDef = !DEF_DD_RE.test(dt.raw) && Array.from(dt.copy).length <= 28 && DEF_DD_RE.test(dd.raw);
        const isDlPair = !/[。！？.!?]$/u.test(dt.copy)
          && Array.from(dt.copy).length <= 28
          && extractMetrics(dt.copy).length === 0
          && Array.from(dd.copy).length <= 40
          && extractMetrics(dd.copy).length >= 1;
        if (!isMdDef && !isDlPair) break;
        listBlocks.push(dt, dd);
        pairs++;
      }
      if (pairs < 2) continue;
    }

    const listText = listBlocks.map((x) => x.copy).join('\n');
    const listMetricSet = new Set(extractMetrics(listText));
    const listCompact = listText.normalize('NFKC').replace(DATE_STRIP_RE, ' ').replace(/\s+/gu, '');
    let dupCount = 0;
    for (const m of leadMetrics) {
      if (listMetricSet.has(m)) {
        dupCount++;
      } else {
        const parts = /^(\d[\d,]*(?:\.\d+)?)([^\d.,/%]+)$/u.exec(m);
        if (parts && listMetricSet.has(parts[1]) && listCompact.includes(parts[2])) dupCount++;
      }
    }
    if (dupCount >= 2) flagged.add(b.number);
  }
  return flagged;
}

function scan(input) {
  if (!input.trim() || /<(?:!doctype\s+html|html|body|h[1-6]|p|section|div)\b/i.test(input)) {
    throw new Error('Supply visible copy as plain text or Markdown, one block per line.');
  }
  const blocks = [];
  let fence;
  for (const [offset, line] of input.split(/\r?\n/).entries()) {
    const raw = line.trim();
    if (fence) {
      if (raw.startsWith(fence) && !raw.replace(/^`+|^~+/, '').trim()) fence = undefined;
      continue;
    }
    fence = raw.match(/^(?:`{3,}|~{3,})/)?.[0];
    if (fence || !raw) continue;
    const level = raw.match(/^(#{1,6})\s+/)?.[1];
    const copy = raw.replace(/^#{1,6}\s+|^(?:[-*+] |\d+[.)] |:\s+)/, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*|__|`/g, '').trim();
    const key = normalize(copy);
    if (!key) continue;
    blocks.push({ number: offset + 1, raw, level, copy, key });
  }
  if (blocks.length === 0) throw new Error('No visible copy found.');
  const duplicateMetricLeads = findDuplicateMetricLeads(blocks);
  const gratuitousIndexNumbering = findGratuitousIndexNumbering(blocks);
  const openingAnchorTocs = findOpeningAnchorTocs(blocks);
  const heroReassuranceClutter = findHeroReassuranceClutter(blocks);

  const warnings = [];
  let heading;
  let firstPause;
  let previous;
  let ending = '';
  let run = 0;
  let legalDocument = false;
  for (const { number, raw, level, copy, key } of blocks) {
    // A new page must not inherit a heading, badge or cadence from the previous one.
    if (level === '#') {
      heading = firstPause = previous = undefined;
      ending = '';
      run = 0;
      legalDocument = LEGAL_DOC_TITLE_RE.test(copy.normalize('NFKC'));
    }
    const report = (rule, related, message) => warnings.push(
      message ? { line: number, rule, related, text: copy, message } : { line: number, rule, related, text: copy },
    );
    for (const [rule, pattern] of hints) if (pattern.test(copy)) report(rule);
    if (!level && hasButtonRemainingCount(raw, copy)) report('button-remaining-count');
    if (duplicateMetricLeads.has(number)) report('duplicate-metric-lead');
    if (openingAnchorTocs.has(number)) report('opening-anchor-toc', openingAnchorTocs.get(number));
    if (heroReassuranceClutter.has(number)) {
      report('hero-reassurance-clutter', heroReassuranceClutter.get(number), HERO_REASSURANCE_MESSAGE);
    }
    if (!legalDocument && hasCyaImplementationDisclaimer(copy)) {
      report('cya-implementation-disclaimer', undefined, CYA_DISCLAIMER_MESSAGE);
    }
    if ((level === '#' || level === '##' || level === '###') && COINED_OR_META_HEADING_RE.test(copy.normalize('NFKC'))) {
      report('coined-or-meta-heading', undefined, COINED_OR_META_HEADING_MESSAGE);
    }
    if (gratuitousIndexNumbering.has(number)) report('gratuitous-index-numbering', gratuitousIndexNumbering.get(number));
    // These are prompts to inspect the layout, never truncation limits.
    if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(copy)) {
      const display = level === '#' || level === '##';
      const lead = !level && heading?.level === '#' && previous?.number === heading.number;
      const compact = copy.normalize('NFKC').replace(/\s+/gu, '');
      if (display && hasHeadlineInventory(compact)) report('headline-inventory');
      if ((display || lead) && hasStackedBio(compact)) report('stacked-bio');
      // Only flag snapshots attached to counts. Their reporting basis needs
      // editorial review. Publication dates and prices have different roles.
      if (/\d(?:本|件|社|名|人|点|店舗|拠点|冊|記事)\(20\d{2}年(?:0?[1-9]|1[0-2])月末?(?:時点|現在)\)/u.test(compact)) {
        report('count-as-of');
      }
      const size = Array.from(copy).length;
      if (level === '##' || level === '###') {
        if (size > (level === '##' ? 26 : 20) || /。(?=\s*[^\s」』）”])/u.test(copy)) {
          report('dense-heading');
        }
      } else if (!level && /^\d+[.)]\s+/u.test(raw) && size > 24) {
        report('long-step');
      } else if (!level && /^(?:before|after|変更前|変更後|導入前|導入後|現状|刷新前|刷新後)\s*[:：]/iu.test(copy)) {
        if (Array.from(copy.replace(/^[^:：]+[:：]\s*/u, '')).length > 28) report('long-comparison');
      }
    }
    if (previous?.key === key) {
      report('adjacent-repeat', previous.number);
    } else if (!level && heading) {
      // Compare just the opening sentence. A useful exception can follow a redundant lead.
      const first = normalize(copy.split(/[。！？!?]|\.(?:\s|$)/u)[0]);
      if (heading.key.length >= 4 && overlaps(heading.key, first)) {
        report('heading-echo', heading.number);
      } else if (heading.level === '##' && previous?.number === heading.number
        && !/^[-*+] |\d+[.)] |^\[[^\]]+\](?:\([^)]+\))?$/u.test(raw)
        && ((NAV_SECTION_HEAD_RE.test(heading.text) && NAV_SUMMARY_LEAD_RE.test(copy))
          || (CONTACT_NAV_HEAD_RE.test(heading.text) && CONTACT_INVITATION_LEAD_RE.test(copy)))) {
        report('navigation-lead', heading.number);
      }
    }
    if (level) {
      if (hasHeadlinePause(copy)) {
        const display = level === '#' || level === '##';
        if (display && firstPause && !firstPause.reported) {
          report('repeated-headline-pause', firstPause.line);
          firstPause.reported = true;
        } else {
          // A lone “even when ...” often introduces a useful condition.
          if (!/も\s*、/u.test(copy)) report('headline-pause');
          if (display) firstPause ??= { line: number, reported: false };
        }
      }
      const suffix = copy.match(/(?:できます|します|する|できる|ます|です|へ|に|を)[。！!]?$/u)?.[0];
      run = suffix && suffix === ending && heading?.level === level ? run + 1 : 1;
      if (run === 3) report('parallel-endings', heading.number);
      ending = suffix;
      heading = { key, level, number, text: copy };
    }
    previous = { key, number };
  }
  return warnings;
}

try {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] === '--help') {
    console.error('Usage: node copywriting-check.mjs <file.md|->');
    if (args[0] !== '--help' || args.length !== 1) process.exitCode = 2;
  } else {
    const copy = readFileSync(args[0] === '-' ? 0 : args[0], 'utf8');
    console.log(JSON.stringify({ warnings: scan(copy) }, null, 2));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
