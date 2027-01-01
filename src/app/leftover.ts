// What was to be replaced or taken out before a post goes out, and still stands in it:
// "[insert link]", "{{name}}", "Sure! Here's a caption for Instagram:", "TBD", "&amp;".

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
  // What an assistant says to the person who asked for the post: "Sure! Here’s a caption for it:".
  new RegExp(
    String.raw`^[*_]*(?:(?:sure|certainly|of course|absolutely|great|here you go)\b[^\n:]{0,30}[,.!—–-]\s*)?here(?:['’]s| is| are)\s` +
      // Not "Here are 5 tips for better posts:".
      String.raw`(?:(?!\b(?:for|to|of|how|about)\b)[^\n:]){0,60}?\b(?:captions?|tweets?|posts?|drafts?|cop(?:y|ies)|rewrites?|(?:versions?|options?|variations?)(?=:| of (?:your|the) | for (?:you|your|the)\b))\b[^\n:]{0,80}:[*_]*\s*$`,
    'im',
  ),
  // The same in other languages: "Chắc chắn rồi! Đây là caption cho Facebook:", "Gerne! Hier ist ein Text:".
  // Not "Claro! Aquí tienes 5 consejos:".
  /^[*_]*[¡\s]*(?:chắc chắn rồi|dạ|vâng|được chứ|tất nhiên|tuyệt vời|claro|por supuesto|con gusto|gerne|natürlich|klar|selbstverständlich|bien sûr|avec plaisir|com certeza|certo|certamente|con piacere|natuurlijk|graag)(?!\p{L})[^\n:]{0,40}?(?<!\p{L})(?:đây là|dưới đây là|aquí (?:tienes|está|va|te)|te dejo|hier (?:ist|sind|kommt|is|zijn)|voici|aqui (?:está|estão|vai)|segue|ecco)(?!\p{L})[^\n:]{0,80}(?<!\p{L})(?:captions?|posts?|tweets?|bài (?:đăng|viết)|nội dung|phiên bản|textos?|texte?|publicaci[oó]n(?:es)?|publications?|publicaç(?:ão|ões)|versi[oó]n(?:es)?|versions?|versõe?s?|versão|version(?:en|i)?|versione|opciones|opções|opzioni|beiträge?|beitrag|vorschl[aä]ge?|legendas?|légendes?|didascalia|didascalie|testo|testi|bericht(?:en)?|teksten?|tekst|bijschrift)(?!\p{L})[^\n:]{0,80}:[*_]*\s*$/imu,
  /^(?:would you like|do you want|want) me to (?:add|adjust|change|create|draft|generate|make|rewrite|shorten|suggest|tailor|turn|write)\b[^\n]{1,200}$/im,
  /^let me know if you(?:['’]d| would) like (?:any|me|a|more|another)\b[^\n]{0,100}\b(?:changes?|tweaks?|adjust\w*|versions?|variations?|options?)\b[^\n]*$/im,
  /\bas an ai (?:language )?model\b/i,
  // And what a person does: "Here you go, at 4pm, write the below".
  /^here you go\b[^\n]{0,80}\b(?:write|caption|below)\b[^\n]*$/im,
]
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
  }
}
