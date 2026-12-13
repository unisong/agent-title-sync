export const DEFAULT_KEYWORD_SEPARATOR = '•';
export const KEYWORD_SEPARATORS = ['·', '‧', '•', '●', '▪', '›', '│'];
export const KEYWORD_SEPARATOR_PATTERN = new RegExp(`[${KEYWORD_SEPARATORS.join('')}▸]`, 'u');

export function resolveKeywordSeparator(value) {
  if (value === '▸') return '›';
  return KEYWORD_SEPARATORS.includes(value) ? value : DEFAULT_KEYWORD_SEPARATOR;
}
