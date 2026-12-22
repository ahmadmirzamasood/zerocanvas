# GitHub App setup (owner)

Pushing generated code to GitHub uses a **GitHub App**, separate from the OAuth app for signing in. Until it exists, the code runs against an in-memory GitHub (`packages/integrations/src/github/mock.ts`).

## Create the app

In GitHub, open Settings → Developer settings → GitHub Apps → **New GitHub App**. Make one for staging and one for production.

| Field | Value |
|---|---|
| Callback URL | `https://<app host>/api/integrations/github/callback` |
| Expire user authorization tokens | On |
| Request user authorization (OAuth) during installation | Off |
| Setup URL | `https://<app host>/api/integrations/github/connect`, with "Redirect on update" on |
| Webhook | Off |
| Repository permissions | **Contents: read and write**, **Metadata: read-only**. Nothing else |
| Where can it be installed | Any account |

Then generate a **client secret** and a **private key** (a `.pem` file).

## Secrets

The publishing code reads these. Set all four as Workers secrets on the web app and on the jobs worker; never commit them or paste them into a chat.

| Name | Value |
|---|---|
| `GITHUB_APP_CLIENT_ID` | The app's client ID |
| `GITHUB_APP_CLIENT_SECRET` | The client secret |
| `GITHUB_APP_PRIVATE_KEY` | The whole `.pem` file |
| `GITHUB_APP_SLUG` | The name in `github.com/apps/<slug>` |

## Check it for real

GitHub's docs don't say how these behave, so try them on a throwaway account before launch:

1. Publish to an **empty** repository. The first commit goes through the Contents API, because the Git Data API can't write to a repository without branches.
2. Commit to the branch by hand, then publish. ZeroCanvas must stop and ask.
3. Remove the repository from the installation, then publish. ZeroCanvas must say it has no access.
