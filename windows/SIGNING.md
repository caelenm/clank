# Code signing (Azure Artifact Signing)

Windows 11's Smart App Control blocks unsigned installers outright, and SmartScreen warns about
them. So every release of clank's installer, uninstaller and PowerShell scripts is signed in CI
with [Azure Artifact Signing](https://learn.microsoft.com/azure/artifact-signing/overview)
(formerly Trusted Signing). A `v*` tag fails without it. Builds on the `windows` branch still
build unsigned.

CI signs in to Azure with GitHub's OIDC token, so no secret is stored in the repo. Only workflow
runs in the `release` environment of `caelenm/clank` can sign.

## One-time setup in Azure (about 20 minutes, plus identity validation)

1. **Artifact Signing account.** In the Azure portal: *Create a resource* → **Artifact Signing
   Account**. Choose a region and the Basic tier (about US$10 a month). Note the account **name**
   and the region's **endpoint**, for example `https://eus.codesigning.azure.net/` for East US.
   The endpoint must match the account's region.
2. **Identity validation.** In the account: *Identity validations* → *New* → **Public**. Individual
   developers and organizations can both validate; check that your country is supported. Microsoft
   verifies you (an ID check for individuals) before you can go on, which can take from hours to a
   few days.
3. **Certificate profile.** In the account: *Certificate profiles* → *Create* → **Public Trust**,
   using the validated identity. Note the profile **name**.
4. **App registration for GitHub.** Microsoft Entra ID → *App registrations* → *New registration*
   (for example "clank-signing"). Note its **Application (client) ID** and the **Directory
   (tenant) ID**. Then *Certificates & secrets* → *Federated credentials* → *Add credential* →
   **GitHub Actions deploying Azure resources**:
   - Organization: `caelenm`, Repository: `clank`
   - Entity type: **Environment**, Environment name: `release`
5. **Permission to sign.** On the certificate profile (*Access control (IAM)* → *Add role assignment*),
   give the app registration the **Artifact Signing Certificate Profile Signer** role. Older
   portals call it *Trusted Signing Certificate Profile Signer*.

## Tell GitHub where to sign

On github.com/caelenm/clank → *Settings* → *Secrets and variables* → *Actions* → **Variables**
(variables, not secrets: none of these is a credential), add:

| Variable | Value |
| --- | --- |
| `AZURE_CLIENT_ID` | the app registration's client ID |
| `AZURE_TENANT_ID` | the tenant ID |
| `AZURE_SUBSCRIPTION_ID` | the subscription the signing account is in |
| `SIGNING_ENDPOINT` | the region endpoint, e.g. `https://eus.codesigning.azure.net/` |
| `SIGNING_ACCOUNT` | the Artifact Signing account name |
| `SIGNING_PROFILE` | the certificate profile name |

The `release` environment appears by itself after the first run. You can add protection rules to
it (Settings → Environments → release), for example to allow only tags.

## Releasing

Bump the version in `apps/clank/umbrel/umbrel-app.yml` and `windows/VERSION`, then push a tag
`v<version>`. CI then:
- signs the scripts
- builds and signs the installer and uninstaller
- checks every signature
- attaches the installer and `SHA256SUMS.txt` to the release

Any push to `windows` with the variables set builds a signed installer as a workflow artifact,
which is a quick way to check the setup.
