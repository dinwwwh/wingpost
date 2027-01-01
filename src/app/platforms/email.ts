import { article, escape, type Photos, type Style } from './article'

/** The words of an article as HTML for an email. `look`: how the place styles a button. */
export const emailHtml = (text: string, look: string, photos: Photos) => {
  const style: Style = {
    paragraph: (words) => `<p>${words}</p>`,
    heading: (words, level) => `<h${level}>${words}</h${level}>`,
    quote: (words) => `<blockquote>${words}</blockquote>`,
    code: (words) => `<pre style="white-space:pre-wrap"><code>${words}</code></pre>`,
    list: (items, ordered, start) =>
      ordered ? `<ol${start === 1 ? '' : ` start="${start}"`}>${items}</ol>` : `<ul>${items}</ul>`,
    item: (words) => `<li>${words}</li>`,
    table: (rows) =>
      `<table border="1" cellpadding="6" style="border-collapse:collapse">${rows}</table>`,
    rule: '<hr>',
    image: (img) => `<p>${img}</p>`,
    button: (words, to) => `<p><a ${look} href="${to}">${words}</a></p>`,
    embed: (url) => `<p><a href="${escape(url)}">${escape(url)}</a></p>`,
  }
  return article(text, style, photos)
}

/** The first photo, the words, then the other photos. */
export const around = ([top, ...rest]: { url: string; alt: string }[], words: string) => {
  const photo = (x: { url: string; alt: string }) =>
    `<p><img src="${escape(x.url)}" alt="${escape(x.alt)}"></p>`
  return [top && photo(top), words, ...rest.map(photo)].filter(Boolean).join('\n')
}
