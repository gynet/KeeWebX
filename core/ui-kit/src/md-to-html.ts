import dompurify from 'dompurify';
import { marked, Renderer, type Tokens } from 'marked';

const whiteSpaceRegex = /<\/?p>|<br>|\r|\n/g;

interface MdConvertResult {
    text?: string;
    html?: string;
}

class MdRenderer extends Renderer {
    override link(token: Tokens.Link): string {
        return super
            .link(token)
            .replace('<a ', '<a target="_blank" rel="noreferrer noopener" ');
    }
}

const MdToHtml = {
    convert(md: string): MdConvertResult | string {
        if (!md) {
            return '';
        }
        const renderer = new MdRenderer();
        const html = marked.parse(md, { async: false, renderer, breaks: true });
        const htmlWithoutLineBreaks = html.replace(whiteSpaceRegex, '');
        const mdWithoutLineBreaks = md.replace(whiteSpaceRegex, '');
        if (htmlWithoutLineBreaks === mdWithoutLineBreaks) {
            return { text: md };
        } else {
            const sanitized: string = dompurify.sanitize(html, { ADD_ATTR: ['target'] });
            return { html: `<div class="markdown">${sanitized}</div>` };
        }
    }
};

export { MdToHtml };
