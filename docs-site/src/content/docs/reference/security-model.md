---
title: Security model
description: "How gh-maintainer protects your GitHub repositories: least-privilege token, secrets as files, the manual fix console, pinned merges, known risks."
---

gh-maintainer holds a token that can merge pull requests and delete branches in all your repositories. If you enable the [manual fix console](#the-fix-console), the status server can also start pods in your cluster and give you a shell in them. This page describes what protects you, and where the limits are.

## Trust boundaries

| Component | Trusts | Treats as untrusted |
|---|---|---|
| Agent | Its config and secret files | PR titles, repository contents |
| Status server | The agent (via `EVENT_TOKEN`), the ingress (basic auth), the terminal token | Request bodies; it re-checks GitHub before every merge |
| Fix-console pod | Nothing outside its own checkout | Everything: you run commands in it, on a repository that may contain a hostile dependency update |
| Widget and desktop app | The status server origin | Links in events (only `http:` and `https:` open, in the system browser) |

## GitHub token scope

The agent and the status server share one **fine-grained personal access token**:

- Contents and Pull requests: read and write.
- Administration, Actions, Issues, Dependabot alerts, Code scanning alerts, Secret scanning alerts and Metadata: read-only.
- **No Workflows permission.** GitHub then rejects any push that adds or changes a file under `.github/workflows`.

The exact list is in the [installation guide](/gh-maintainer/guides/installation/#github-fine-grained-token-github_token).

## Secrets handling

- **Files, not environment variables.** The agent reads `GITHUB_TOKEN` and `EVENT_TOKEN` from files under `/secrets` (a secret volume, mode 0400, group 10001). No secret enters the agent's process environment.
- **Kept out of git config.** Clones use the token only in the clone and push command lines. Right after cloning, the remote URL is reset to the public URL without credentials.
- **Scrubbed from messages.** Every error message and event is scrubbed of the tokens and of any `x-access-token:...@` credential before it leaves the agent.
- **Never in findings.** Secret scanning findings never copy the secret value, and scanner output is never included in error messages.
- **Redacted in logs.** The status server redacts `Authorization` headers from its request log. The desktop app logs only the server URL without credentials.

## The fix console

The manual fix console (see [Fix manually](/gh-maintainer/guides/manual/#fix-manually)) is **remote code execution** in a pod in your cluster: whoever gets a terminal can run any command there, with a GitHub token that can push to one repository. It is optional, off by default, and protected by **two secrets**:

| Secret | Protects | Where it lives |
|---|---|---|
| Ingress basic auth | The whole widget and API, including `/fix-sessions`, from outside the cluster. Inside the cluster the base NetworkPolicy lets agent pods and the ingress and `kube-system` namespaces reach the status server directly, without basic auth. | The `gh-maintainer-auth` or `gh-maintainer-traefik-auth` Secret |
| `TERMINAL_TOKEN` | Opening and closing a session. A valid basic-auth login is not enough to get a shell. | The Secret `gh-maintainer`, and the browser's `localStorage` |

If only the basic-auth login leaks, the console stays closed. If only `TERMINAL_TOKEN` leaks, it stays closed from outside the cluster, but a compromised pod in a namespace the NetworkPolicy admits can reach `/fix-sessions` without basic auth, and then `TERMINAL_TOKEN` is the only guard. Treat both like root access to the namespace: use a strong `TERMINAL_TOKEN` (`openssl rand -hex 32`) and rotate it by changing the Secret and restarting the status server. With none of the four terminal variables set, the routes answer `503 terminal disabled` and no code path creates a pod.

### What limits a session

- **Isolation.** The pod runs as uid 10001 (non-root), with all capabilities dropped, no privilege escalation, the `RuntimeDefault` seccomp profile, CPU and memory limits and a 2-hour `activeDeadlineSeconds`. It has **no Kubernetes service account token**, so the shell cannot call the cluster API.
- **Network.** A NetworkPolicy allows DNS and egress on port 443 to the public internet only. Private, link-local and CGNAT ranges are excluded, which blocks the cluster network, node services and the cloud metadata address, provided your nodes and API server have private addresses. A node or API server on a public IP stays reachable on port 443. NetworkPolicy cannot filter by host name, so any public HTTPS host is reachable (an attacker with a shell can send data out). It only works on a CNI that enforces NetworkPolicy.
- **Token scope.** The GitHub token is a GitHub App installation token for **one repository**, valid for about an hour, with Contents write and Metadata read. It is stored in a per-session Secret mounted read-only as a file, and a git credential helper hands it out to `github.com` only. It is not in the environment or the arguments, but anything running in the pod can read the file while the session lives.
- **No workflow-file edits.** The App has no Workflows permission, so GitHub refuses a push that changes `.github/workflows`. This does not stop a push from running the PR's existing workflows; see Known risks.
- **Time and count.** One session per PR, one console at a time per session (a second window takes over and the first is disconnected), 30 minutes without terminal activity and 55 minutes in total (shorter than the GitHub token's one hour). Sessions and their Secrets are deleted when they end, and the token is revoked on a best-effort basis. A status-server restart ends live sessions: it deletes their pods.
- **A human still decides.** The agent never merges a PR that carries your commit. It goes to the approval queue with reason `manual-fix`.

### Terminal tickets and origin

The WebSocket cannot send an `Authorization` header from a browser, so the widget first POSTs `/fix-sessions` with the token and gets a **single-use ticket** that is valid for 60 seconds. The ticket travels in the WebSocket URL, so it appears in ingress access logs, and in Fastify's default 404 message for a bad path. This has a low impact: it works once, and only for 60 seconds.

The server also compares the WebSocket `Origin` header with the `Host` header and refuses a mismatch with 403, so a page on another site cannot open a terminal in a logged-in browser. Reverse proxies in front of the status server must **pass the original `Host` header through**; nginx and Traefik do by default.

### Hardening you should add

- **Pod Security Admission is enforced on the namespace.** `deploy/base/namespace.yaml` labels `gh-maintainer` with `pod-security.kubernetes.io/enforce: restricted`. The status server can create pods in its own namespace, so without the label a compromised status server could create a privileged or `hostPath` pod. All of the repository's own workloads, including the session pod, comply with the `restricted` profile. On an existing install the label arrives when you re-apply the namespace manifest (`kubectl apply -f deploy/base/namespace.yaml`). Check first with `kubectl label --dry-run=server --overwrite namespace gh-maintainer pod-security.kubernetes.io/enforce=restricted`. If you add your own workloads to the namespace, they must comply too.
- **Secret list access.** The status server's Role allows `list` on Secrets in the namespace, so it can read every Secret there, including `gh-maintainer` (the GitHub token, the event token and the App key). RBAC cannot limit `list` to labelled Secrets. Pods `create` and `pods/exec` in the same namespace give the same reach anyway, so the Role does not add much beyond what the console needs. It does mean that a compromised status server is equal to a compromised namespace.
- **Keep the console off if you do not use it.** Do not add the component.

### Commit identity

Commits from the console use the git identity `gh-maintainer fix shell <noreply@github.com>`, unless you change it in the shell. The agent treats any commit that is not made by Dependabot as foreign, so these commits stop auto-merge and send the PR to the approval queue.

## Merge safety

- **No default owner.** `owner` and the status server's `OWNER` have no usable default. The shared manifests carry the placeholder `CHANGE_ME`, which fails validation, so an unedited install stops at start instead of acting on someone else's account.
- **Only Dependabot's own PRs** are considered: the author must be `dependabot[bot]`.
- **Foreign-commit detection.** Every commit must be authored by `dependabot[bot]` and committed by `dependabot[bot]` or GitHub itself. Any other commit sends the PR to the approval queue (reason `manual-fix`).
- **Conservative classification.** Only plain numeric versions in the PR title are parsed. Grouped updates and anything unparseable count as major.
- **Pinned merges.** The agent and the **Approve** button pass the head SHA whose checks they read. A push in between makes GitHub refuse the merge.
- **Re-check on Approve.** The status server checks that the PR is still open, green, mergeable and not blocked by branch protection before it merges.

## Web and API protection

- **Basic auth at the ingress.** The UI routes are behind HTTP basic auth (bcrypt htpasswd), through the ingress-nginx annotations in the base or the Traefik Middleware of the `deploy/components/traefik` component, and served over TLS only.
- **Allow-listed paths.** The Ingress routes only `/`, `/state`, `/info`, `/stream`, `/preview`, `/runs/*`, `/approve/*`, `/reject/*` and `/assets/*`, plus `/fix-sessions` when the [fix console component](/gh-maintainer/guides/installation/#manual-fix-console-optional) is used and `/run-now` when the [run-now component](/gh-maintainer/guides/installation/#run-now-optional) is used. Agent routes such as `/events` are not routed, and a new route stays unreachable until it is added to the list.
- **Bearer token for ingest.** `/events` and the agent's meta routes require `Authorization: Bearer <EVENT_TOKEN>`, compared in constant time, before the request body is parsed.
- **CSRF protection.** `/approve` and `/reject` require `Content-Type: application/json`. A cross-site form cannot send that without a CORS preflight, which the server never answers.
- **No error details leak.** GitHub failures on approve and reject answer a generic `502` or `503`; details stay in the server log.

## Kubernetes hardening

Both workloads run with:

- a non-root user (uid and gid 10001; the Dockerfiles also set `USER 10001`),
- a read-only root filesystem, with writable `emptyDir` volumes only where needed,
- `allowPrivilegeEscalation: false`, all capabilities dropped and the `RuntimeDefault` seccomp profile,
- no mounted service account token (the status server mounts one only when the fix console is enabled, to talk to the Kubernetes API),
- CPU and memory limits (agent: 2 CPU, 3 Gi; status server: 500m, 512 Mi).

NetworkPolicies deny all ingress traffic in the namespace by default, and let the status server accept traffic only from the ingress controller's namespace and from agent pods. Egress stays open, because the agent and the status server need GitHub. The fix console adds a stricter policy for its session pods (see above). NetworkPolicy only works with a CNI that enforces it, such as Calico.

## Known risks

These are documented limitations.

- **A console push runs CI with your Actions secrets.** A push from the console to the Dependabot branch is not made by Dependabot, so GitHub runs the PR's existing workflows with the repository's full Actions secrets, with the new dependency's code, **before** any human approval. Withholding the Workflows permission only blocks edits to workflow files. Use the console only on repositories where that is acceptable, and review the PR's diff before you push.

- **The token is in the clone command line.** While a clone runs, the token is visible in `/proc/<pid>/cmdline` to processes in the same pod.
- **Git identities can be forged.** The foreign-commit check protects against casual edits, not against a malicious collaborator with push access who forges Dependabot's identity.
- **0.x minor bumps auto-merge.** Plain semver treats `0.4.1 → 0.5.0` as minor.
- **Approve merges even in dry run.** Dry run only affects the agent.
- **The desktop app stores the basic-auth password in plain text** in its `settings.json`. Use a dedicated htpasswd user.
- **Base images are not digest-pinned.** `node:22-slim` is a tag, and apt packages float. The scanner binaries are pinned and checked by SHA-256.
- **Single status-server replica.** There is no high availability; the widget is down during restarts while the agent keeps working.
- **The desktop app is not code-signed.** Verify that you download it from the project's GitHub releases or Actions runs.

## Reporting a vulnerability

Don't open a public issue for a security problem. Report it privately through GitHub private vulnerability reporting: open the repository's **Security** tab and click **Report a vulnerability**. Only the latest release receives fixes. The full policy is in [SECURITY.md](https://github.com/pierrejochem/gh-maintainer/blob/main/SECURITY.md).
