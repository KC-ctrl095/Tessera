import { Icon, type IconName } from "../icons";

const EXT_ICON: [RegExp, IconName][] = [
  [/\.(png|jpe?g|gif|webp|svg|bmp|heic|avif)$/i, "image"],
  [/\.(pdf|docx?|odt|rtf|pages|epub)$/i, "book"],
  [/\.(zip|tar|gz|tgz|xz|7z|rar|zst)$/i, "archive"],
  [/\.(rs|ts|tsx|js|jsx|mjs|py|go|rb|java|kt|swift|c|h|cpp|hpp|cs|php|sh|sql|lua|toml|ya?ml|json|xml|html?|css)$/i, "variable"],
  [/\.(csv|tsv|xlsx?|ods|numbers)$/i, "layoutGrid"],
];

/** An icon for a file, by its extension. */
export function FileIcon(props: { name: string; size?: number }) {
  const icon = () => EXT_ICON.find(([re]) => re.test(props.name))?.[1] ?? "file";
  return <Icon name={icon()} size={props.size ?? 15} class="file-icon" />;
}
