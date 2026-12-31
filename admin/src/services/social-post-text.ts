export function socialPostText(title: string, url: string, limit: number): string {
  const prefix = 'Blog Post: ';
  const link = url.trim();
  const suffix = `\n${link}`;
  const available = limit - prefix.length - [...suffix].length;
  if (!link || available < 1) throw new Error('The article link does not fit in a social post.');

  const characters = [...title.trim().replace(/\s+/g, ' ')];
  const heading =
    characters.length > available
      ? `${characters
          .slice(0, available - 1)
          .join('')
          .trimEnd()}…`
      : characters.join('');
  return `${prefix}${heading}${suffix}`;
}
