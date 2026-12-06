/**
 * Customer reply classification — deterministic, rule-based.
 *
 * Categories (task §7):
 *   product_inquiry   产品询价
 *   quote_request     报价请求
 *   catalog_request   产品目录请求
 *   sample_request    样品请求
 *   tech_consult      技术参数咨询
 *   partnership       合作意向
 *   not_interested    暂无需求
 *   opt_out           拒绝联系或退订
 *   auto_reply        自动回复
 *   bounce            退信
 *   other             其他
 *
 * Rules are transparent and auditable — no fabricated AI judgements. An
 * optional LLM endpoint (EMAIL_AI_ENDPOINT) can be layered on later for
 * intent scoring, but classification defaults to these auditable rules.
 */

export type ReplyCategory =
  | 'product_inquiry'
  | 'quote_request'
  | 'catalog_request'
  | 'sample_request'
  | 'tech_consult'
  | 'partnership'
  | 'not_interested'
  | 'opt_out'
  | 'auto_reply'
  | 'bounce'
  | 'other';

export interface ClassificationResult {
  category: ReplyCategory;
  confidence: number;
  /** One of zh/en/es/other — used to pick the reply language. */
  language: 'zh' | 'en' | 'es' | 'other';
  /** True when this reply must NOT be auto-answered (risk topics present). */
  requiresHuman: boolean;
  /** Short machine-readable reason for the decision (audit trail). */
  reason: string;
}

interface Rule {
  category: ReplyCategory;
  keywords: RegExp;
  weight: number;
}

const AUTO_REPLY_PATTERNS: RegExp[] = [
  /auto-?reply|autoresponder|自动回复|out of office|out of the office|fuera de la oficina|vacation reply|on annual leave|away from (the )?office|automatic reply/i,
  /^auto:|^\[auto/i,
];

const BOUNCE_PATTERNS: RegExp[] = [
  /delivery (status )?notification|mailer daemon|mail delivery subsystem|undeliverable|delivery has failed|delivery failure|mailbox unavailable|no existe|adresse inconnue|returned mail|postmaster@/i,
];

const OPT_OUT_PATTERNS: RegExp[] = [
  /unsubscribe|d unsubscribe|remove me|do not contact|no (me )?contactar|retírame|退订|不要再联系|停止邮件|opt[- ]out/i,
];

const HIGH_RISK_PATTERNS: RegExp[] = [
  /price list| quotation|quote for|best price|fob|cif|ex[- ]?works|payment|pi |proforma|invoice|contract|delivery time|lead time|支付|合同|发票|交期|precio|pago|contrato|plazo/i,
];

const RULES: Rule[] = [
  { category: 'sample_request', weight: 3, keywords: /\bsample[s]?\b|muestra|样品|打样/i },
  { category: 'catalog_request', weight: 3, keywords: /catalog(ue)?|brochure|cat[aá]logo|catálogo|目录|link to (view|see) your products|product list|ver sus productos/i },
  { category: 'quote_request', weight: 3, keywords: /\bquot(e|ation)\b|cotizaci[oó]n|报价|price for|价格/i },
  { category: 'product_inquiry', weight: 2, keywords: /interest(ed)? in|info(rmation)? about|more about|need|looking for|interesado|informaci[oó]n|询|需要|采购/i },
  { category: 'tech_consult', weight: 3, keywords: /spec(ification)?s?|material|brass|ss304|ss316|pressure|thread|connect(ion|or)|standard|certificat|参数|材质|认证|norma|certificado/i },
  { category: 'partnership', weight: 3, keywords: /partnership|cooperat|distribut(or|orship|ion)|agency|represent|合作|代理|colaboraci[oó]n|distribuidor/i },
  { category: 'not_interested', weight: 3, keywords: /not interested|no (thanks|gracias)|not relevant|no need|没有需求|不需要|暂时不需要/i },
];

export function classifyReply(input: { subject: string; text: string; fromPostmaster?: boolean }): ClassificationResult {
  const subject = input.subject ?? '';
  const text = input.text ?? '';
  const haystack = `${subject}\n${text}`;

  if (input.fromPostmaster === true || BOUNCE_PATTERNS.some((pattern) => pattern.test(haystack))) {
    return { category: 'bounce', confidence: 0.95, language: detectLanguage(haystack), requiresHuman: true, reason: 'delivery-status/postmaster pattern' };
  }
  if (OPT_OUT_PATTERNS.some((pattern) => pattern.test(haystack))) {
    return { category: 'opt_out', confidence: 0.9, language: detectLanguage(haystack), requiresHuman: true, reason: 'opt-out keyword' };
  }
  if (AUTO_REPLY_PATTERNS.some((pattern) => pattern.test(haystack)) && text.length < 1200) {
    return { category: 'auto_reply', confidence: 0.85, language: detectLanguage(haystack), requiresHuman: false, reason: 'auto-reply pattern' };
  }

  let best: { rule: Rule; hits: number } | null = null;
  for (const rule of RULES) {
    const matches = haystack.match(new RegExp(rule.keywords.source, 'gi'));
    const hits = matches?.length ?? 0;
    if (hits > 0 && (best === null || hits * rule.weight > best.hits * best.rule.weight)) {
      best = { rule, hits };
    }
  }

  const requiresHuman = HIGH_RISK_PATTERNS.some((pattern) => pattern.test(haystack));
  if (best === null) {
    return {
      category: 'other',
      confidence: 0.4,
      language: detectLanguage(haystack),
      requiresHuman,
      reason: requiresHuman ? 'no category matched but risk keywords present' : 'no category matched',
    };
  }
  const confidence = Math.min(0.9, 0.55 + best.hits * 0.1);
  return {
    category: best.rule.category,
    confidence,
    language: detectLanguage(haystack),
    requiresHuman,
    reason: `matched "${best.rule.category}" rules (${best.hits} hit(s))${requiresHuman ? ' + risk keywords' : ''}`,
  };
}

export function detectLanguage(text: string): 'zh' | 'en' | 'es' | 'other' {
  if (/[\u4e00-\u9fff]/.test(text)) {
    return 'zh';
  }
  if (/\b(gracias|hola|buen[aó]s?|d[ií]as|productos|suministro|manguera|cat[aá]logo|favor)\b/i.test(text)) {
    return 'es';
  }
  if (/\b(the|and|for|please|thanks|regards|we|your|our)\b/i.test(text)) {
    return 'en';
  }
  return 'other';
}

export const REPLY_CATEGORY_LABELS_ZH: Record<ReplyCategory, string> = {
  product_inquiry: '产品询价',
  quote_request: '报价请求',
  catalog_request: '产品目录请求',
  sample_request: '样品请求',
  tech_consult: '技术参数咨询',
  partnership: '合作意向',
  not_interested: '暂无需求',
  opt_out: '拒绝联系或退订',
  auto_reply: '自动回复',
  bounce: '退信',
  other: '其他',
};
