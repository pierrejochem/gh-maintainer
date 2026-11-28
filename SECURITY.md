# Security policy

## Supported versions

| Version | Supported |
|---|---|
| Latest release | Yes |
| Older releases, `main` between releases | No |

Fixes ship in a new release. Upgrade to the latest release before reporting.

## Reporting a vulnerability

Please do not open a public issue, pull request or discussion for a security problem.

Report it privately through GitHub private vulnerability reporting:

1. Open the repository's **Security** tab.
2. Click **Report a vulnerability**.
3. Describe the problem, the affected version or commit, and the steps to reproduce it. Include a proof of concept if you have one.

You get an acknowledgement in the advisory thread. The fix and its disclosure are coordinated there, and you are credited in the published advisory unless you ask not to be.

Of particular interest: anything that lets an outside party make the agent merge, push or run code, leaks tokens from the status-server or the images, or bypasses the status-server's authentication.
