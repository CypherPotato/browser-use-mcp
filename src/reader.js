const { pageCall } = require("./elements");

const maxReadLength = 20000;

async function readPage(session, { filter, maxLength = maxReadLength, outline, raw } = {}) {
  const contents = session.view.webContents;
  const text = session.network.redact(await pageCall(session, null, function (raw) {
    if (raw) {
      return document.documentElement.outerHTML;
    }

    const skipped = new Set(["audio", "canvas", "embed", "head", "noscript", "object", "script", "style", "svg", "template", "video"]);
    const blocks = new Set([
      "address", "article", "aside", "details", "dd", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer",
      "form", "header", "li", "main", "nav", "p", "section", "summary"
    ]);
    const collapse = text => text.replace(/\s+/g, " ");

    const render = (node, depth) => {
      if (node.nodeType === 3) {
        return collapse(node.nodeValue);
      }

      if (node.nodeType !== 1) {
        return "";
      }

      const tag = node.localName;
      const concealed = skipped.has(tag)
        || node.getAttribute("aria-hidden") === "true"
        || (!node.checkVisibility({ visibilityProperty: true }) && getComputedStyle(node).display !== "contents");
      if (concealed) {
        return "";
      }

      const source = tag === "slot" && node.assignedNodes().length
        ? node.assignedNodes()
        : (node.shadowRoot || node.contentDocument?.body || node).childNodes;
      const inner = (nextDepth = depth) => [...source].map(child => render(child, nextDepth)).join("");
      const line = () => collapse(inner()).trim();
      const wrap = marker => {
        const text = line();
        return text ? `${marker}${text}${marker}` : "";
      };
      const heading = /^h([1-6])$/.exec(tag);

      if (heading) {
        return `\n\n${"#".repeat(Number(heading[1]))} ${line()}\n\n`;
      }

      if (tag === "ul" || tag === "ol") {
        const items = [...node.children]
          .filter(child => child.localName === "li")
          .map((item, index) => `${"  ".repeat(depth)}${tag === "ol" ? `${index + 1}.` : "-"} ${render(item, depth + 1).trim()}`);
        return `\n\n${items.join("\n")}\n\n`;
      }

      if (tag === "table") {
        const rows = [...node.rows].map(row => `| ${[...row.cells].map(cell => collapse(render(cell, depth)).trim().replaceAll("|", "\\|")).join(" | ")} |`);
        if (rows.length) {
          rows.splice(1, 0, `|${" --- |".repeat(node.rows[0].cells.length)}`);
        }
        return `\n\n${rows.join("\n")}\n\n`;
      }

      if (tag === "a") {
        const text = line();
        return text && node.href ? `[${text}](${node.href})` : text;
      }

      return {
        b: () => wrap("**"),
        blockquote: () => `\n\n${inner().trim().split("\n").map(text => `> ${text}`).join("\n")}\n\n`,
        br: () => "\n",
        code: () => wrap("`"),
        em: () => wrap("*"),
        hr: () => "\n\n---\n\n",
        i: () => wrap("*"),
        img: () => node.alt ? `![${node.alt}](${node.currentSrc || node.src})` : "",
        pre: () => `\n\n\`\`\`\n${node.textContent.replace(/\n$/, "")}\n\`\`\`\n\n`,
        strong: () => wrap("**")
      }[tag]?.() ?? (blocks.has(tag) ? `\n\n${inner().trim()}\n\n` : inner());
    };

    return render(document.body, 0)
      .replace(/(?<=\S)[ \t]{2,}(?=\S)/g, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n\n[ \t]+(?![-\d])/g, "\n\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }, Boolean(raw)));
  const wanted = String(filter || "").toLowerCase();
  const sections = [{ level: 0, lines: [], title: "" }];
  let fenced = false;
  let content = text;

  for (const line of raw ? [] : text.split("\n")) {
    fenced = line.startsWith("```") ? !fenced : fenced;
    const heading = fenced ? null : /^(#{1,6}) (.+)$/.exec(line);
    if (heading) {
      sections.push({ level: heading[1].length, lines: [], title: heading[2] });
    }

    sections.at(-1).lines.push(line);
  }

  if (outline && !raw) {
    const headings = sections.filter(section => section.level && section.title.toLowerCase().includes(wanted));
    content = [
      "# Outline",
      `Source: ${session.network.redact(contents.getURL())}`,
      "",
      ...(headings.length
        ? headings.map(section => `${"  ".repeat(section.level - 1)}- ${section.title}`)
        : [wanted ? "No matching headings" : "No headings found"])
    ].join("\n");
  } else if (wanted && !raw) {
    let open = 0;
    const picked = sections.filter(section => {
      if (section.level && (!open || section.level <= open)) {
        open = section.title.toLowerCase().includes(wanted) ? section.level : 0;
      }

      return open > 0;
    });
    const lines = picked.length
      ? picked.flatMap(section => section.lines)
      : text.split("\n").filter(line => line.toLowerCase().includes(wanted));
    content = lines.join("\n").trim() || "No matching page sections";
  }

  const limit = Number(maxLength) > 0 ? Number(maxLength) : content.length;

  return {
    url: contents.getURL(),
    title: contents.getTitle(),
    content: content.length > limit
      ? `${content.slice(0, limit)}\n[truncated ${content.length - limit} of ${content.length} characters; narrow with { filter } or { outline: true }, or raise maxLength]`
      : content
  };
}

module.exports = { readPage };
