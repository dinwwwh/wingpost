// The names of columns in plans that are not in English, and what stands in them: "Ngày đăng",
// "Nội dung", "Uhrzeit", "Publicado". Many leave the signs on the letters out: "Ngay dang".
import { unaccented } from '../../core/words'

/** The name in English, and the others: Vietnamese, Spanish, German, French, Portuguese, Italian, Dutch... */
const HEADS = Object.entries({
  'Text':
    'nội dung bài|nội dung bài đăng|nội dung bài viết|nội dung đăng|thông điệp|chú thích|texto|textos|mensaje|leyenda|pie de foto|texto del post|beitrag|beitragstext|bildunterschrift|nachricht|texte|légende|legenda|mensagem|texto do post|testo|didascalia|messaggio|tekst|bijschrift|bericht|treść|teks|metin|本文|投稿文|投稿内容|テキスト|文案|正文|貼文|본문|텍스트|текст|текст поста',
  // What may be its topic only, when there is one of those too.
  'Description':
    'nội dung|bài viết|bài đăng|mô tả|contenido|descripción|publicación|inhalt|beschreibung|contenu|publication|conteúdo|descrição|postagem|publicação|contenuto|descrizione|inhoud|omschrijving|opis|konten|isi|içerik|açıklama|内容|內容|내용|контент|содержание|описание',
  'Date':
    'ngày|thứ|thứ ngày|ngày trong tuần|wochentag|día de la semana|jour de la semaine|dia da semana|giorno della settimana|dag van de week|dzień tygodnia|hari|gün|haftanın günü|曜日|星期|요일|день|день недели|день тижня|ngày đăng|ngày đăng bài|ngày xuất bản|lịch đăng|fecha|fecha de publicación|día|datum|veröffentlichungsdatum|veröffentlichung|date de publication|jour|data|data de publicação|data da postagem|data di pubblicazione|dia|giorno|publicatiedatum|dag|data publikacji|dzień|tanggal|tanggal posting|tarih|yayın tarihi|日付|投稿日|投稿日時|公開日|日期|发布日期|發布日期|날짜|게시일|дата|дата публикации',
  'Month': 'tháng|mes|monat|mois|mês|mese|maand|miesiąc|bulan|ay|月|月份|월|месяц',
  'Time':
    'giờ|giờ đăng|giờ đăng bài|khung giờ|thời gian|thời gian đăng|hora|hora de publicación|horario|uhrzeit|zeit|heure|heure de publication|horário|hora da postagem|horário de publicação|ora|orario|tijd|tijdstip|godzina|czas|jam|waktu|saat|時間|時刻|投稿時間|时间|发布时间|發布時間|시간|время',
  'Channel':
    'kênh|kênh đăng|nền tảng|nền tảng đăng|nền tảng xuất bản|mạng xã hội|canal|canales|red|red social|redes|redes sociales|plataforma|plataformas|kanal|kanäle|plattform|plattformen|netzwerk|réseau|réseau social|réseaux|réseaux sociaux|canaux|plateforme|plateformes|rede|rede social|redes sociais|canais|piattaforma|piattaforme|canale|canali|kanaal|kanalen|kanał|kanały|platforma|媒体|平台|渠道|プラットフォーム|チャンネル|플랫폼|채널|платформа|канал|соцсеть|соцсети',
  'Status':
    'trạng thái|tình trạng|estado|estatus|statut|statut de validation|statut de validation des publications|état|situação|status de produção|stato|durum|ステータス|状態|状态|狀態|상태|статус',
  'Image':
    'hình|hình ảnh|ảnh|link ảnh|link hình ảnh|tệp|imagen|imágenes|foto|fotos|archivo|archivos|creatividad|bild|bilder|datei|dateien|medien|grafik|visuel|visuels|fichier|fichiers|imagem|imagens|arquivo|arquivos|mídia|immagine|immagini|afbeelding|afbeeldingen|beeld|zdjęcie|zdjęcia|grafika|gambar|görsel|画像|写真|動画|图片|圖片|이미지|사진|изображение|картинка|фото|видео',
  'Image idea':
    'ý tưởng hình ảnh|ý tưởng ảnh|ý tưởng thiết kế|mô tả hình ảnh|mô tả ảnh|gợi ý hình ảnh|hình ảnh gợi ý|idea visual|idea de imagen|descripción de la imagen|descripción visual|sugerencia visual|bildidee|bildbeschreibung|bildvorschlag|visuelle idee|idée visuelle|idée de visuel|description du visuel|suggestion visuelle|suggestion de visuel|ideia de imagem|ideia visual|sugestão de imagem|sugestão visual|idea visiva|idea immagine|descrizione immagine|beeldidee|idee voor beeld',
  'Notes':
    'ghi chú|ghi chú nội bộ|nota|notas|notiz|notizen|bemerkung|bemerkungen|anmerkung|anmerkungen|remarque|remarques|observações|observaciones|opmerking|opmerkingen|notatki|заметки|примечание|备注|備註|備考|メモ|메모|비고',
  'Script': 'kịch bản|guion|guión|skript|drehbuch|scénario|roteiro|sceneggiatura|copione',
  'Audio': 'âm thanh',
  'Link':
    'liên kết|đường dẫn|enlace|enlaces|lien|liens|collegamento|bağlantı|tautan|リンク|链接|連結|링크|ссылка',
  'Hashtags': 'hashtagi|хештег|хэштег|ハッシュタグ|话题标签|해시태그|хештеги|хэштеги',
  'First comment':
    'bình luận đầu|bình luận đầu tiên|comment đầu|comment đầu tiên|primer comentario|erster kommentar|premier commentaire|primeiro comentário|primo commento|eerste reactie',
  'Alt text':
    'văn bản thay thế|texto alternativo|alternativtext|texte alternatif|testo alternativo|alternatieve tekst',
  'Campaign': 'chiến dịch|campaña|kampagne|campagne|campanha|campagna|kampania|кампания',
  'Category':
    'chủ đề|danh mục|nhãn|categoría|etiqueta|etiquetas|kategorie|catégorie|étiquette|categoria|categorie|kategoria|カテゴリ|カテゴリー|类别|분류|категория|рубрика',
  'Format':
    'định dạng|loại nội dung|loại bài|formato|tipo de contenido|tipo de conteúdo|type de contenu|type de publication|tipo di contenuto|формат',
  'Posted': 'đã đăng|publicado|veröffentlicht|gepostet|publié|postado|pubblicato|geplaatst',
  'Due date':
    'hạn|hạn chót|fecha límite|fecha de entrega|abgabe|frist|date limite|échéance|prazo|data limite|scadenza',
  'Created':
    'ngày tạo|fecha de creación|erstellt|erstellt am|date de création|data de criação|data di creazione',
}).flatMap(([name, others]) => others.split('|').map((x) => [unaccented(x), name] as const))
const IN_ENGLISH = new Map(HEADS)

/** Words that many use as they are: "Ảnh/Video", "Nội dung & Hashtags". */
const SAME = /^(caption|content|copy|hash ?tags?|image|link|media|photo|post|text|video)s?$/

/** What a column is called in English, when it is one of these: also "Thông điệp / Nội dung". */
export function inEnglish(name: string) {
  const all = unaccented(name)
    .split(/\s*[/&]\s*/)
    .map((x) => IN_ENGLISH.get(x.trim()) ?? (SAME.test(x.trim()) ? '' : undefined))
  return all.includes(undefined) ? undefined : all.find(Boolean)
}

/** In a Status: it is out. Not "Đã gửi": that is to someone who looks it over. */
export const IS_OUT =
  'đã (?:đăng(?! ký)|xuất bản)|publicad[oa]s?|postad[oa]|veröffentlicht|gepostet|publiée?s?|postée?|pubblicat[oaie]|gepubliceerd|geplaatst|opublikowan[oeya]|diterbitkan|yayınlandı|公開済み?|投稿済み?|已发布|已發布|게시됨|опубликован[оы]?'
/** It never will be. */
export const IS_OFF =
  'đã hủy|đã huỷ|hủy|huỷ|từ chối|cancelad[oa]|rechazad[oa]|abgesagt|abgelehnt|storniert|annulée?|refusée?|rejeitad[oa]|annullat[oa]|rifiutat[oa]|geannuleerd|afgewezen|anulowan[oeya]|dibatalkan|iptal|отменен[оа]?'
/** It may go out. Not "geplant", an idea for many, nor "pronto": in Spanish that is "soon". */
export const IS_READY =
  'đã duyệt|đã phê duyệt|sẵn sàng|đã lên lịch|chờ đăng|chốt|aprobad[oa]|list[oa]|programad[oa]|aprovad[oa]|agendad[oa]|freigegeben|genehmigt|approuvée?|validée?|prête?|programmée?|approvat[oa]|programmat[oa]|goedgekeurd|ingepland|zatwierdzon[oeya]|gotow[oeya]|disetujui|dijadwalkan|onaylandı|hazır|承認済み?|予約済み?|已批准|已审核|已排期|승인됨|예약됨|утвержден[оа]?|одобрен[оа]?|готов[оа]?'
/** Yes, in a box. */
export const IS_YES = 'có|sí|sì|ja|oui|sim|tak|evet|да|是'
/** Nothing. */
export const IS_NONE =
  'không|không có|không cần|ningun[oa]|kein|keine|keines|aucune?|nenhuma?|nessun[oa]|geen|brak|нет|なし|无|無'
/** Every channel. */
export const IS_ALL =
  'tất cả|tất cả các kênh|tất cả kênh|tod[oa]s|todas las redes|todas as redes|alle|alle kanäle|tous|toutes|tous les réseaux|tutti|tutte|wszystkie|semua|hepsi|全部|すべて|모두|все'
