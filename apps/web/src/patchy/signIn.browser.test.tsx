import type { DesktopSignInAnswer, DesktopSignInRequest } from "@patchy-desktop/contracts/patchy";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { type McpSignInStep, useMcpSignInDialog } from "~/components/chat/McpSignInDialog";

import { render, stubGlobal } from "../../test/render";

const PAGE =
  "https://linear.example/authorize?state=s1&redirect_uri=http%3A%2F%2F127.0.0.1%3A43117%2Fcallback";
const ANSWER = "http://127.0.0.1:43117/callback?code=c1&state=s1";

function stubDesktop() {
  const answers: Array<(answer: DesktopSignInAnswer) => void> = [];
  const bridge = {
    receiveSignInCallback: vi.fn(
      (_request: DesktopSignInRequest) =>
        new Promise<DesktopSignInAnswer>((resolve) => answers.push(resolve)),
    ),
    cancelSignInCallback: vi.fn(async (_attempt: string) => undefined),
    openExternal: vi.fn(async (_url: string) => true),
    revealWindow: vi.fn(async () => undefined),
  };
  return Object.assign(stubGlobal("desktopBridge", bridge), { ...bridge, answers });
}

function SignIn({
  complete,
  agentListens = false,
}: {
  complete: (callbackUrl: string) => Promise<McpSignInStep<unknown>>;
  agentListens?: boolean;
}) {
  const { begin, dialog } = useMcpSignInDialog({
    server: "linear",
    start: async () => ({ ok: true, value: { authorizationUrl: PAGE, agentListens } }),
    complete,
  });
  return (
    <>
      <button type="button" onClick={() => void begin()}>
        Sign in
      </button>
      {dialog}
    </>
  );
}

const dialog = () => page.getByRole("dialog", { name: "Sign in to linear" });
const field = () => page.getByLabelText("Address of the page your browser opened");

it("finishes on the desktop with nothing pasted", async () => {
  using desktop = stubDesktop();
  const complete = vi.fn(async (_url: string) => ({ ok: true, value: null }) as const);
  await using screen = await render(<SignIn complete={complete} />);
  await screen.getByRole("button", { name: "Sign in" }).click();
  await vi.waitFor(() => expect(desktop.receiveSignInCallback).toHaveBeenCalledOnce());
  await expect.element(page.getByText("Finish in your browser.")).toBeVisible();
  await expect.element(field()).not.toBeInTheDocument();

  desktop.answers[0]!({ kind: "answered", callbackUrl: ANSWER });
  await expect.element(dialog()).not.toBeInTheDocument();
  expect(complete.mock.calls).toEqual([[ANSWER]]);
  expect(desktop.revealWindow).toHaveBeenCalledOnce();
});

it("stops listening when closed, and starts over after a refusal", async () => {
  using desktop = stubDesktop();
  const complete = vi.fn(async (_url: string) => ({ ok: false, message: "Declined." }) as const);
  await using screen = await render(<SignIn complete={complete} />);
  await screen.getByRole("button", { name: "Sign in" }).click();
  await vi.waitFor(() => expect(desktop.answers).toHaveLength(1));
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.element(dialog()).not.toBeInTheDocument();
  const first = desktop.receiveSignInCallback.mock.calls[0]![0].attempt;
  expect(desktop.cancelSignInCallback).toHaveBeenCalledWith(first);
  desktop.answers[0]!({ kind: "answered", callbackUrl: ANSWER });
  expect(complete).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Sign in" }).click();
  await vi.waitFor(() => expect(desktop.answers).toHaveLength(2));
  desktop.answers[1]!({ kind: "answered", callbackUrl: ANSWER });
  await expect.element(page.getByRole("alert")).toHaveTextContent("Declined.");
  await page.getByRole("button", { name: "Try again" }).click();
  await vi.waitFor(() => expect(desktop.answers).toHaveLength(3));
});

it("asks an agent that listens here itself, and shows why its sign-in failed", async () => {
  for (const outcome of ["finished", "failed"] as const) {
    using desktop = stubDesktop();
    const steps: Array<McpSignInStep<unknown>> = [
      { ok: false, message: "Not an address." },
      outcome === "finished" ? { ok: true, value: null } : { ok: false, message: "Refused." },
    ];
    const complete = vi.fn(async (_url: string) => steps.shift()!);
    await using screen = await render(<SignIn complete={complete} agentListens />);
    await screen.getByRole("button", { name: "Sign in" }).click();
    await vi.waitFor(() => expect(desktop.answers).toHaveLength(1));
    desktop.answers[0]!({ kind: "taken" });
    await vi.waitFor(() => expect(desktop.openExternal).toHaveBeenCalledWith(PAGE));
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    if (outcome === "finished") await expect.element(dialog()).not.toBeInTheDocument();
    else await expect.element(page.getByRole("alert")).toHaveTextContent("Refused.");
    expect(complete.mock.calls).toEqual([["?"], ["?"]]);
  }
});

it("gives up on an agent that never says, and never waits on one that isn't listening", async () => {
  const refuse = async () => ({ ok: false, message: "Not an address." }) as const;
  {
    using desktop = stubDesktop();
    const now = vi.spyOn(Date, "now");
    await using screen = await render(<SignIn complete={refuse} agentListens />);
    await screen.getByRole("button", { name: "Sign in" }).click();
    await vi.waitFor(() => expect(desktop.answers).toHaveLength(1));
    desktop.answers[0]!({ kind: "taken" });
    await vi.waitFor(() => expect(desktop.openExternal).toHaveBeenCalledOnce());
    now.mockReturnValue(Date.UTC(2999, 0));
    await expect.element(page.getByRole("button", { name: "Try again" })).toBeVisible();
    now.mockRestore();
  }
  using desktop = stubDesktop();
  await using screen = await render(<SignIn complete={refuse} />);
  await screen.getByRole("button", { name: "Sign in" }).click();
  await vi.waitFor(() => expect(desktop.answers).toHaveLength(1));
  desktop.answers[0]!({ kind: "taken" });
  await expect.element(field()).toBeVisible();
  expect(desktop.openExternal).not.toHaveBeenCalled();
});

it("asks for the address in a plain browser", async () => {
  await using screen = await render(<SignIn complete={async () => ({ ok: true, value: null })} />);
  await screen.getByRole("button", { name: "Sign in" }).click();
  await expect.element(field()).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Open sign-in page" })).toBeVisible();
});
