// What the help decides without a page: what a search finds, how the articles
// are grouped, and which article belongs to a view.

// groupsOf keeps the order of the articles, which the server sorted.
export function groupsOf(articles) {
  const groups = new Map();
  for (const article of articles) groups.set(article.group, [...groups.get(article.group) || [], article]);
  return [...groups];
}

export const pageGroup = "这一页怎么用";

export const pageArticle = (articles, view) => articles.find(item => item.group === pageGroup && item.pages?.includes(view));

export const relatedTo = (articles, view) => articles.filter(item => item.group !== pageGroup && item.pages?.includes(view));

const sentences = text => text.split(/\n|(?<=[。！？；])/).map(line => line.trim()).filter(Boolean);

// search finds the articles that hold every word of text, those that hold them
// in the title first, then in the summary and keywords. Each comes with the
// sentence that was hit and the section it stands in. Chinese is matched as
// the substring it is.
export function search(articles, text) {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const holds = source => words.every(word => source.toLowerCase().includes(word));
  return articles.flatMap(article => {
    const about = [article.title, article.summary, article.keywords].join("\n");
    const all = about + "\n" + article.sections.map(section => section.title + "\n" + section.text).join("\n");
    if (!holds(all)) return [];
    let hit = { section: "", sentence: article.summary };
    // A sentence of the text is preferred to the heading it stands under.
    const linesOf = (section, text) => sentences(text).map(sentence => ({ section: section.id, sentence }));
    const lines = [
      ...article.sections.flatMap(section => linesOf(section, section.text)),
      ...article.sections.flatMap(section => linesOf(section, section.title)),
    ];
    const has = line => words.filter(word => line.sentence.toLowerCase().includes(word)).length;
    const best = lines.reduce((found, line) => has(line) > (found ? has(found) : 0) ? line : found, null);
    if (best && !holds(article.title)) {
      // A heading that was hit alone says less than what stands under it.
      const under = article.sections.find(section => section.title === best.sentence)?.first;
      hit = under ? { section: best.section, sentence: best.sentence + "：" + under } : best;
    }
    return [{ article, ...hit, score: holds(article.title) ? 3 : holds(about) ? 2 : 1 }];
  }).sort((a, b) => b.score - a.score);
}
