# KERBIQ Stamp Release

[![Timestamped by KERBIQ](https://kerbiq.eu/assets/badge.svg)](https://kerbiq.eu/)

Timestamp every release of your repository on Algorand mainnet. The action hashes each release asset and the source archive of the tag **on the runner**, anchors all hashes in **one** Algorand transaction (Merkle batch), and attaches a `.kerbiq.json` proof next to every file. Anyone can later prove that exactly these bytes existed at release time, without trusting you or KERBIQ.

Only SHA-256 hashes leave the runner. File contents are never sent to KERBIQ.

## Usage

1. Get a free API key at [kerbiq.eu/en/api-key](https://kerbiq.eu/en/api-key/) (1,000 stamps per month, up to 100 files per release).
2. Add it as a repository secret named `KERBIQ_API_KEY` (Settings → Secrets and variables → Actions).
3. Add `.github/workflows/stamp-release.yml`:

```yaml
name: Timestamp release
on:
  release:
    types: [published]
permissions:
  contents: write
jobs:
  stamp:
    runs-on: ubuntu-latest
    steps:
      - uses: kerbiq/stamp-action@v1
        with:
          api-key: ${{ secrets.KERBIQ_API_KEY }}
```

Publish a release. The action then:

- downloads every asset of the release and the tag's source archive and hashes them,
- stamps all hashes in one transaction,
- attaches `<asset>.kerbiq.json` for every asset, plus `<repo>-<tag>-source.tar.gz` (the exact archive that was stamped, because GitHub's generated archives are not guaranteed to stay byte-identical) and its proof,
- adds a short "Timestamped on Algorand" section with a link to a public proof page per file to the release notes,
- writes the same table to the job summary.

Re-running the job is safe: already stamped files cost nothing and get their existing proof, old proof files and the notes section are replaced.

### Release built in the same workflow

Releases created with the default `GITHUB_TOKEN` do not trigger other workflows. If your release job creates the release itself, add the step at the end of that job instead:

```yaml
      - uses: kerbiq/stamp-action@v1
        with:
          api-key: ${{ secrets.KERBIQ_API_KEY }}
          tag: ${{ github.ref_name }}
          files: |
            dist/*.tar.gz
            dist/*.zip
```

`files` also works without any release (for example on a scheduled build): proofs are written next to the matched files, so you can upload them as workflow artifacts.

## Inputs

| Input | Default | |
| --- | --- | --- |
| `api-key` | (required) | KERBIQ API key, from a secret |
| `github-token` | `${{ github.token }}` | needs `contents: write` to attach files and edit notes |
| `tag` | event's release / pushed tag | release to stamp |
| `files` | | extra local files, glob per line (`*`, `**`, `?`) |
| `release-assets` | `true` | stamp all files attached to the release |
| `source-archive` | `true` | stamp the tag's `.tar.gz` and attach that exact file |
| `upload` | `true` | attach the `.kerbiq.json` files to the release |
| `release-notes` | `true` | add the proof section to the release notes |
| `api-url` | `https://kerbiq.de/api/v1` | |

## Outputs

`txid` (Algorand transaction), `root` (Merkle root in the transaction note), `count`, `proofs` (JSON array of `{name, hash, proof, page}`).

## Verify a release file

```bash
npx kerbiq verify app.tar.gz.kerbiq.json app.tar.gz
```

This checks the proof directly against a public Algorand indexer and never contacts KERBIQ. You can also open the proof page linked in the release notes or drop the files on [kerbiq.eu/en/verify](https://kerbiq.eu/en/verify/). Format: [PROOF-FORMAT.md](https://github.com/kerbiq/kerbiq/blob/main/PROOF-FORMAT.md).

## Badge

Show that your releases are timestamped:

```markdown
[![Timestamped by KERBIQ](https://kerbiq.eu/assets/badge.svg)](https://kerbiq.eu/)
```

## Honest limits

- A timestamp proves that the bytes existed at that time and are unchanged since. It does not prove who wrote them, and it is not a qualified eIDAS timestamp or legal advice.
- Each file counts as one stamp against your monthly quota. Free keys allow up to 100 files per batch; bigger releases are split automatically into several transactions.
- The post-quantum state proof chain is added to the proof 25 to 70 minutes after stamping. Proofs attached right after release contain the transaction and its inclusion proof; `npx kerbiq refresh <file>.kerbiq.json` fetches the complete version later.

MIT licensed. Zero dependencies, runs on Node 24.
