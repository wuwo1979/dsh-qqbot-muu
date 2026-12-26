import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

// Keep the existing single authenticated HTML response. Read decorations from
// the same extension root as the page, including when the host overrides it.
export function renderInterviewPage(pagePath) {
  const page = readFileSync(pagePath, 'utf8');
  if (!page.includes('<!--studio-style-->')) return page;
  try {
    const read = file => readFileSync(join(dirname(pagePath), 'ui', file), 'utf8');
    const css = read('studio.css');
    const orbit = read('orbit.svg');
    return page.replace('<!--studio-style-->', () => '<style>' + css + '</style>')
      .replace('<!--studio-orbit-->', () => orbit);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return page; // During a partial upgrade keep the original controls available.
  }
}
