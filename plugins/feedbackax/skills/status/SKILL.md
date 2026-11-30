---
name: status
description: Show whether feedback.ax is installed and working: binary version, device key id, upload setting, queue state, and recent sessions. Use when the user asks if feedback.ax is set up or why a report did not send.
disable-model-invocation: true
---
Run this command with the Bash tool and report its output verbatim:

```sh
sh "${CLAUDE_PLUGIN_ROOT}/scripts/fx.sh" status
```

If it prints `feedbackax binary not installed yet`, tell the user the binary downloads in the background after session start and to retry in a minute. Include the tail of the install log it printed.
