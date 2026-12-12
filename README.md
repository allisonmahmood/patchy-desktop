# Patchy Desktop

Patchy Desktop gives people a place to work with their own agents and their company's tools.
Ask an assistant which deals need attention, open the sales tool beside the answer, then ask
it to check again every Monday. People can do that without learning how to code or configure
an agent's connections.

## How Desktop and Cloud fit together

Desktop runs on the person's computer. It brings conversations, assistants, schedules and
tools into one window. The person chooses their agent and uses their existing subscription.
Developer mode makes projects, terminals and source control available when needed.

[Patchy Cloud](https://github.com/allisonmahmood/patchy-cloud) hosts the tools and data.
It decides which patches the person can open and which actions an agent may perform for them.
A person can open a patch as a page or ask their assistant to use the tools its builder exposed.
They can ask an agent to build and publish a new patch, too.

See [PATCHY.md](PATCHY.md) for a local test company, the Cloud compatibility check and the
guide to changing the app.

## Working in this repo

Clone this repository and start from `main`. Use the Node and pnpm versions in
[package.json](package.json). A normal checkout includes everything needed for Desktop.
The separate Cloud checkout is only needed to run a local Cloud instance.

```sh
pnpm install --frozen-lockfile
pnpm patchy:desktop
```

This launches the development app. It can start without a Cloud connection. Use a local test
company to check the full workflow. The personal app has its own home and connects to live
Cloud, so keep it out of tests.

Run `pnpm check` for formatting, types and lint. Run `pnpm patchy:guard` to check the boundary
with the base app. The `desktop-base` branch holds the imported snapshots for that check.
Use a merge commit for base updates so those snapshots remain in the history of `main`.

Open-source notices are in [third-party-licenses](third-party-licenses/).
