/** For Command Prompt on Windows, and for the Terminal elsewhere. */
export function setVariableCommand(
  name: string,
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return `${platform === "win32" ? "set" : "export"} ${name}=${value}`;
}

export function startPaperCommand(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32"
    ? "server\\start.bat"
    : "(cd server && java -Xms4G -Xmx4G -jar paper.jar --nogui)";
}
