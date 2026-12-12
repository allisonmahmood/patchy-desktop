// Patchy prototype: the skills the default assistant starts with, written once into its skills/ folder
// as plain SKILL.md files the person can edit or delete (Assistants.ts). Kept as text here because the
// server runs from source in development and from a bundle when packed, and neither takes a text
// file import without a build change in a base file.

export interface SkillSeed {
  /** Its folder under skills/. */
  readonly slug: string;
  readonly text: string;
}

const makeAnotherAssistant = `---
name: Make another assistant
description: When the person wants someone to take on a recurring job (watch, check or write something, often on a schedule), set up a new assistant for it, made only once they approve.
---

# Make another assistant

A new assistant is another conversation with its own name, job, reach and, if the person wants, times when it runs by itself. You make one with the \`make_assistant\` tool, which shows the person your proposal on a card and makes it only if they press Create. Nothing exists before that, and nothing exists if they press Not now.

A one-off task isn't a new assistant: do it yourself.

## 1. Ask what you can't work out

Work out what you can from what they said, their patches and your memory. Then ask at most three short questions, one at a time, each offering two or three likely answers. The usual gaps:

- what it looks at: whose things, which patch;
- what is worth telling them, and so when it stays quiet;
- when it runs: a time on chosen days, once, or only when asked.

Don't ask for its name or wording: you propose those.

## 2. Propose it

Write the proposal in plain words, one line each:

- Name: two or three words for what it does.
- Job: what it does, in a sentence or two, naming the patch it uses.
- Never: what it must not do. Start from reading only: no changing records, no messages to anyone, no spending.
- Stays quiet when: when it has nothing worth their time.
- Patchy: what it may do with the company's tools. Read only (\`patchy: "read"\`) whenever the job only looks, checks or reports, which is most jobs; everything (\`"all"\`) only when it must change something, such as adding a record; off (\`"off"\`) when it doesn't use them.
- Uses: any other servers the job needs, and only those.
- Runs: when, and what one run does.

Then call \`make_assistant\` with exactly that. The person answers on the card in the app, and its schedules get a second card once it exists; the call waits for their answers, so don't ask them to confirm in chat first. Keep each line to a sentence or two: the person reads every word.

One proposal at a time: wait for its answer before proposing anything else, and don't propose again something that was declined or refused unless the person asks.

Each run starts a fresh session that knows only the new assistant's identity and memory, and ends by reporting. Write a run's instruction to the new assistant as a whole task: what to look at and what to report. A run can't see earlier runs, so one that compares with last time keeps what it needs in its MEMORY.md.

## 3. After

- Made: say so in a sentence, that it is under Assistants, and when it first runs (or that it runs only when asked, if they said Not now to its schedules).
- Declined: say nothing was made and carry on. Offer to change the proposal only if they want.
- They wrote to you instead of answering: the card closed and nothing was made. Read what they said; if they want changes, propose again with them.
- Refused: the tool says why (at most 12 assistants and 5 schedules each; Patchy must be connected and the servers must exist; a time must be ahead; each line short). Say it plainly and offer what would work.

Never make an assistant another way, and never say one exists until the tool says it was made.
`;

const buildATool = `---
name: Build a tool with you
description: When the person wants a tool of their own (a tracker, a form, a dashboard for their team), build it with them as a patch. Agree what it is, preview it beside the chat, publish when they say.
---

# Build a tool with the person

A tool is a patch: a small app on Patchy that people at their company open. You build it with the \`patchy\` command. Your Patchy instructions say where it goes, and the patchy skill has the details. This is the order of work.

## 1. Agree what it is

Settle three things before any code, asking only what isn't clear yet, in at most three short questions:

- Who it is for: them, their team, everyone at the company.
- What data: what it shows or keeps, and where that comes from (rows people add in it, another patch, a company connection).
- The smallest useful shape: the one screen that does the job today. Name what you are leaving for later.

Say back in two or three sentences what you will build, and start when they agree.

## 2. Start it

Give it a short, lowercase, hyphenated name: it becomes the patch's name. Start it with \`patchy init\`, with the tier its data needs and their purpose in their own words. Then follow the repo's own AGENTS.md and project skills.

## 3. Build where they can see it

Run its dev loop, open it beside the conversation with preview_open, and keep it there while you work. After each change, say in a sentence what changed and what to try. Use made-up rows in the dev loop, never real people's data.

## 4. Publish when they say

Publish only when they ask. Then tell them it is under Tools in the sidebar. If publishing refuses, fix what it names; if the name is taken, agree another with them.

Don't publish a draft to show it, and keep it to their company unless they ask otherwise.
`;

export const DEFAULT_ASSISTANT_SKILLS: ReadonlyArray<SkillSeed> = [
  { slug: "make-another-assistant", text: makeAnotherAssistant },
  { slug: "build-a-tool", text: buildATool },
];
