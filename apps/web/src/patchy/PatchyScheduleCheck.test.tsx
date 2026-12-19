import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { ScheduleCheck } from "./PatchyScheduleCheck";

it("shows every approved read before opening the code, and keeps it inspectable later", () => {
  const check = {
    condition: "Review open offers",
    code: "return;",
    reads: [
      { patch: "pilot", tool: "latest" },
      { server: "mail", tool: "search_threads" },
      { server: "calendar", tool: "get_event" },
    ],
    account: {
      company: "Pilot",
      person: "A",
      instanceUrl: "https://pilot.invalid",
      binding: "private",
    },
    connections: [
      { server: "mail", origin: "https://mail.invalid" },
      { server: "calendar", origin: "https://calendar.invalid" },
    ],
  };
  const render = (approval: boolean) =>
    renderToStaticMarkup(<ScheduleCheck check={check} clock={{}} approval={approval} />);
  const [approval] = render(true).split("<details>");
  const [, details] = render(false).split("<details>");
  for (const scope of [approval, details]) {
    expect(scope).toContain("pilot/latest");
    expect(scope).toContain("mail/search_threads");
    expect(scope).toContain("https://mail.invalid");
    expect(scope).toContain("calendar/get_event");
    expect(scope).toContain("https://calendar.invalid");
    expect(scope).not.toContain("private");
  }
});
