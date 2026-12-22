// Map a repository spec link such as `ccdp.md#wire-limits` to its published page.
export function specHref(url) {
  const match = /^(?:\.\/)?([^/#?]+)\.md(#.*)?$/.exec(url);
  return match ? `/specs/${match[1] === 'libid' ? '' : `${match[1]}/`}${match[2] || ''}` : url;
}

// Keep repository Markdown links and headings usable on the published spec pages.
export default function specMarkdown() {
  return (tree, file) => {
    if (!file.path?.includes('/specs/')) return;
    if (tree.children[0]?.type === 'heading' && tree.children[0].depth === 1) {
      tree.children.shift();
    }
    function rewrite(node) {
      if (node.type === 'link' || node.type === 'definition') {
        node.url = specHref(node.url);
      }
      node.children?.forEach(rewrite);
    }
    rewrite(tree);
  };
}
