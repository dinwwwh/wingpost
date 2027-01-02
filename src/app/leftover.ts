// What was to be replaced or taken out before a post goes out, and still stands in it:
// "[insert link]", "{{name}}", "Sure! Here's a caption for Instagram:", "TBD", "&amp;".

/** What a cell shows while its formula waits or has failed, in Excel or Google Sheets: "#REF!", "#N/A". */
export const FAILED =
  /^Loading\.{3}$|(?<![\p{L}\d])#(?:N\/A|[¡¿]?(?:REF|VALUE|NAME|DIV\/0|NUM|NULL|SPILL|CALC|FIELD|ERROR|BEZUG|WERT|ZAHL|VALEUR|NOM|NOMBRE|NOME|VALOR|BLOCKED|CONNECT|BUSY)[!?])(?![\p{L}\d])/u

/** What an assistant says after the posts it wrote. */
export const OFFERS = [
  /^(?:would you like|do you want|want) me to (?:add|adjust|change|convert|create|design|draft|generate|make|rewrite|shorten|suggest|tailor|turn|write)\b[^\n]{1,200}$/im,
  /^let me know if you(?:(?:['’]d| would) like| want| need) (?:any|me|a|more|another)\b[^\n]{0,100}\b(?:changes?|tweaks?|adjust\w*|versions?|variations?|options?)\b[^\n]*$/im,
  // "If you’d like, I can also write hashtags for each.", "Feel free to adjust the tone to match your brand."
  /^(?:if you(?:['’]d like| would like| like| want| prefer),? i can (?:also )?|feel free to )(?:adapt|add|adjust|change|create|customi[sz]e|design|draft|edit|generate|make|modify|rewrite|suggest|tailor|turn|tweak|write)\b[^\n]{0,80}\b(?:captions?|posts?|tweets?|hashtags?|emojis?|versions?|variations?|carousels?|tone|brand)\b[^\n]*$/im,
  // "Happy to adjust the tone or length of any of these."
  /^(?:i['’]m )?happy to (?:adapt|adjust|change|make|rewrite|tailor|tweak|write)\b[^\n]{0,80}\b(?:these|this|tone|length|versions?|captions?|posts?)\b[^\n]*$/im,
  // In other languages: "Bạn có muốn mình viết thêm không?", "¿Quieres que lo adapte a tu marca?".
  // Not "¿Quieres que te ayudemos a encontrar tu hogar?".
  /^(?=[^?\n]*(?<!\p{L})(?:viết|chỉnh|sửa|rút (?:gọn|ngắn)|phiên bản|giọng|(?:ngắn|dài) hơn|adapt|[ée]cri|escrib|escrev|reescr|redact|r[ée]dig|schreib|anpass|umformul|übersetz|(?:ri)?scriv|schrijf|aanpas|text|tekst|testo|vers[iã]|ton[eo]?(?!\p{L})|toon|acort|kürz|raccourc|accorci|publica[cçt]|beitr|postage|legenda|légende|didascali|captions?|posts?(?!\p{L})|hashtags?|emojis?))(?:bạn có (?:muốn|cần) (?:mình|tôi|em)|nếu (?:bạn )?(?:muốn|cần), (?:mình|tôi|em) có thể|¿(?:quieres|te gustaría|deseas) que|si quieres, puedo|(?:möchtest du|möchten sie|soll ich)(?:, dass ich)?|wenn du möchtest, kann ich|(?:souhaitez-vous|souhaites-tu|veux-tu|voulez-vous) que j(?:e|(?=['’]))|si tu veux, je peux|si vous (?:le )?(?:souhaitez|voulez), je peux|(?:você )?(?:quer|gostaria) que eu|se quiser, posso|(?:vuoi|vorresti) che|se vuoi, posso|wil je dat ik)(?!\p{L})[^\n]{1,200}$/imu,
]
const LEFT = [
  // What to do there: "[Your company]", "<insert link here>".
  /(?<!\w)[[<](?:insert|add|enter|paste|replace|fill in|your)\s[^\]>\n]{1,60}[\]>](?!\()/i,
  // In other languages: "[chèn link]", "[Link einfügen]".
  /(?<!\p{L})\[(?:(?:chèn|điền|nhập|insertar?|insiere|inserte|añad[ae]|añadir|insére[rz]?|insérez|ajoute[rz]|inserir|insira|adicione|adicionar|inserisci|aggiungi)\s[^\][\n]{1,60}|[^\][\n]{1,60}\s(?:einfügen|eintragen|ergänzen|invoegen))\](?!\()/iu,
  // What is to come there: "[link]", "[link here]". "[Link in bio]" is meant.
  /(?<!\w)\[(?:link|url|name|date|time|price|website|handle|hashtags?|emojis?|placeholder|tb[acd]|x{1,4})(?: here)?\](?!\()/i,
  // "[Product name]". Many begin a post with "[SAVE THE DATE]" or "[HOT PRICE]".
  /(?<!\w)\[(?!Save the)[^\][\n]{0,40}[\s@](?:[Ll]ink|[Uu]rl|URL|[Nn]ame|[Dd]ate|[Tt]ime|[Pp]rice|[Ww]ebsite|[Hh]andle|[Hh]ashtags?|[Ee]mojis?|[Pp]laceholder|NAME|LINK|WEBSITE|HANDLE|HASHTAGS?|PLACEHOLDER|TB[ACD]|[Xx]{1,4})(?: (?:here|HERE))?\](?!\()/,
  // "[tên sản phẩm]", "[nombre del producto]", "[Name des Produkts]".
  /(?<!\p{L})\[(?:tên (?:sản phẩm|công ty|thương hiệu|cửa hàng|shop|quán|khách|bạn|của|địa điểm)[^\][\n]{0,30}|số điện thoại|địa chỉ|(?:nombre|nom|nome|[Nn]ame) (?:de|du|do|da|des|der|del|della|dell)[\s'’][^\][\n]{1,40}|enlace|nombre|lien|nom|nome|enlace aquí|lien ici|link aqui)\](?!\()/u,
  /\{\{\s*[\p{L}_][\p{L}\d_. -]{0,40}\}\}/iu,
  // As in posts from a blog, or of another app; and "{Hi|Hello}", of which some apps take one.
  /\{(?:(?:first|last|company)?[ _]?name|title|link|url|summary|tags|price|date|time|when|place|city|company)\}/i,
  /\{[^{}|:;\n]{1,60}(?:\|[^{}|:;\n]{0,60}){1,20}\}/,
  /\bx{2,}\s?%(?![\da-f]{2})|[$€£]x{1,4}\b/i,
  /\blorem ipsum\b/i,
  // What a program left of a new line, a sign or a letter: "\n", "&amp;", "â€™", "Ã©".
  /\\n\\n|(?<=[\p{L}\d.!?:)]{2})\\n(?=[\p{Lu}\d#•@-])/u,
  /&(?:amp|quot|apos|nbsp|lt|gt|[lr][sd]quo|hellip|[mn]dash|#0?39|#x27);/i,
  /â€[™œ“”¦]|Ã[©¨¡³±¼¶¤§ªº´¢]|\uFFFD/,
  /\[object Object\]/,
  // What Facebook, Instagram and LinkedIn write below a post that is copied there, or in place of its end.
  /(?:…|\.{3})\s?(?:see more|xem thêm|ver más|ver mais|voir plus|mehr (?:ansehen|anzeigen))$/im,
  /^(?:see translation|xem bản dịch|ver traducción|ver tradução|voir la traduction|übersetzung anzeigen)$/im,
  FAILED,
  // What an assistant says to the person who asked for the post: "Sure! Here’s a caption for it:".
  new RegExp(
    String.raw`^[*_]*(?:(?:sure|certainly|of course|absolutely|great|here you go)\b[^\n:]{0,30}[,.!—–-]\s*)?here(?:['’]s| is| are)\s` +
      // Not "Here are 5 tips for better posts:".
      String.raw`(?:(?!\b(?:for|to|of|how|about)\b)[^\n:]){0,60}?\b(?:captions?|tweets?|posts?|drafts?|cop(?:y|ies)|rewrites?|(?:versions?|options?|variations?)(?=:| of (?:your|the) | for (?:you|your|the)\b))\b[^\n:]{0,80}:[*_]*\s*$`,
    'im',
  ),
  // The same in other languages: "Chắc chắn rồi! Đây là caption cho Facebook:", "Gerne! Hier ist ein Text:".
  // Not "Claro! Aquí tienes 5 consejos:".
  /^[*_]*[¡ ]*(?:chắc chắn rồi|dạ|vâng|được chứ|tất nhiên|tuyệt vời|claro|por supuesto|con gusto|gerne|natürlich|klar|selbstverständlich|bien sûr|avec plaisir|com certeza|certo|certamente|con piacere|natuurlijk|graag)(?!\p{L})[^\n:]{0,40}?(?<!\p{L})(?:đây là|dưới đây là|aquí (?:tienes|está|va|te)|te dejo|hier (?:ist|sind|kommt|is|zijn)|voici|aqui (?:está|estão|vai)|segue|ecco)(?!\p{L})[^\n:]{0,80}(?<!\p{L})(?:captions?|posts?|tweets?|bài (?:đăng|viết)|nội dung|phiên bản|textos?|texte?|publicaci[oó]n(?:es)?|publications?|publicaç(?:ão|ões)|versi[oó]n(?:es)?|versions?|versõe?s?|versão|version(?:en|i)?|versione|opciones|opções|opzioni|beiträge?|beitrag|vorschl[aä]ge?|legendas?|légendes?|didascalia|didascalie|testo|testi|bericht(?:en)?|teksten?|tekst|bijschrift)(?!\p{L})[^\n:]{0,80}:[*_]*\s*$/imu,
  ...OFFERS,
  /\bas an ai (?:language )?model\b/i,
  // And what a person does: "Here you go, at 4pm, write the below".
  /^here you go\b[^\n]{0,80}\b(?:write|caption|below)\b[^\n]*$/im,
]
/** More than one to pick from: "Caption 1: …", "Caption 2: …"; "Option 1" only alone on its line. */
const FIRST = /^[*_# ]*(?:caption|version|variation|draft|post|tweet|option) ?[1a]\b/im
const SECOND =
  /^[*_# ]*(?:(?:caption|version|variation|draft|post|tweet) ?(?:2|b)\b ?[:.)–—-](?!\d)|option ?(?:2|b)\b[*_:.)–— -]*$)/im
/** A text or comment that is nothing else. */
const ONLY =
  /^[^\p{L}\p{N}]*(?:tb[acd]|to be (?:added|confirmed|decided|done|written)|to ?do|pending|x{2,})[^\p{L}\p{N}]*$/iu

/** The first such words in these texts. Code between backticks is left out: it may be about them. */
export const leftIn = (texts: (string | null | undefined)[]) => {
  for (const raw of texts) {
    if (!raw) continue
    const text = raw.replace(/`[^`]*`/g, '')
    if (ONLY.test(text)) return text.trim()
    for (const x of LEFT) {
      const found = x.exec(text)?.[0].trim()
      if (found) return found
    }
    const first = FIRST.exec(text)
    const second = first && SECOND.exec(text.slice(first.index))?.[0].trim()
    if (second) return second
  }
}
