import { expect, it } from "vitest";
import { setVariableCommand, startPaperCommand } from "./commands.js";

it("names commands that exist on the system they are typed on", () => {
  expect(setVariableCommand("A", "b", "win32")).toBe("set A=b");
  expect(setVariableCommand("A", "b", "darwin")).toBe("export A=b");
  expect(startPaperCommand("win32")).toBe("server\\start.bat");
  expect(startPaperCommand("darwin")).toBe(
    "(cd server && java -Xms4G -Xmx4G -jar paper.jar --nogui)",
  );
});
