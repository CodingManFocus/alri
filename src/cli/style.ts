export type CliTone =
  | "brand"
  | "heading"
  | "success"
  | "warning"
  | "error"
  | "info"
  | "muted";

const ansiByTone: Readonly<Record<CliTone, string>> = {
  brand: "\u001B[1;36m",
  heading: "\u001B[1;36m",
  success: "\u001B[32m",
  warning: "\u001B[33m",
  error: "\u001B[31m",
  info: "\u001B[36m",
  muted: "\u001B[2m",
};

const ansiReset = "\u001B[0m";

export const alriBanner = String.raw`    _    _     ____  ___
   / \  | |   |  _ \|_ _|
  / _ \ | |   | |_) || |
 / ___ \| |___|  _ < | |
/_/   \_\_____|_| \_\___|`;

export function paint(text: string, tone: CliTone, enabled: boolean): string {
  if (!enabled || text.length === 0) {
    return text;
  }
  return `${ansiByTone[tone]}${text}${ansiReset}`;
}

export function styleHelp(help: string, enabled: boolean): string {
  if (!enabled) {
    return help;
  }

  return help
    .split("\n")
    .map((line, index) => {
      if (index === 0 && line.startsWith("ALRI")) {
        return paint(line, "brand", true);
      }
      if (/^[A-Z][^:]*:$/u.test(line)) {
        return paint(line, "heading", true);
      }

      const entry = /^(  )(\S(?:.*?\S)?)(\s{2,})(\S.*)$/u.exec(line);
      if (entry === null) {
        return line;
      }
      return `${entry[1]}${paint(entry[2] ?? "", "info", true)}${entry[3]}${entry[4]}`;
    })
    .join("\n");
}
