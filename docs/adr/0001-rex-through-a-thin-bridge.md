# Reach Rex only through a thin bridge, with the rules in JS

The list reaches Rex only through one long-running Lua script, the bridge, which talks to the list over a Unix socket: the bridge connects with `nc -U` through `rex.exec.start{stdin=true}`, because a blocking `io.read` in a Rex script stops its events and timers. The bridge only passes Rex events to the list and runs the Rex calls the list asks for; placement, following, leaving a tab where the list is alone, finding the list's own session, opening the list and building the snapshot all live in the JS Rex port, tested with an in-memory bridge. We chose this so that every Rex rule sits where `node --test` can reach it without Rex, at the cost of following waiting on node, and of needing an `nc` with `-U` (without one the list runs as no-Rex and says so).

One call stays outside the bridge on purpose: opening a PR's URL with `rex open`. It asks Rex to open a URL on the app's computer (with its localhost forwarding), not about tabs, panes or sessions, and it must keep working in no-Rex and demo mode, where there is no bridge.

## Considered options

- **Rules in Lua.** The fastest moves, but the trickiest code would sit where the tests cannot reach it without LuaJIT and a fake `rex`, or without a running Rex.
- **A `rex` process per call, as before.** No protocol, but 19 calls in 7 styles, placement kept in both JS and Lua, and `--open`, showing a tab and the width memory untestable.
- **`client.perform` per request.** Rex's own request queue and timeouts, but a `rex` process for each request (~60 ms), which makes a snapshot built in JS slow.
- **A tailed request file.** Works with only `tail`, but the file grows with every request, and requests and replies travel on two channels.
