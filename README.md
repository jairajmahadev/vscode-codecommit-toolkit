<img src="resources/icon.png" alt="CodeCommit Toolkit icon" width="80">

# CodeCommit Toolkit

VS Code extension for AWS CodeCommit. Right now you can sign in to AWS, browse your repos and branches, and clone them. Pull request support is what I'm working on next.

Still early (v0.0.1), not on the marketplace yet.

## Features

- Sign in with AWS: opens the normal AWS sign-in page in your browser, same as `aws login`. You don't need the AWS CLI for this.
- Sign in with your organization (IAM Identity Center): enter your start URL, sign in, then pick an account and role.
- Use an AWS profile from ~/.aws/config or ~/.aws/credentials.
- See your repos and their branches in the sidebar, and switch region.
- Clone a repo over HTTPS. You don't need git credentials or git-remote-codecommit.
- Copy clone URLs, or open the repo in the AWS console.

## Running it

You need Node, Git and VS Code 1.85+.

```
npm install
npm run compile
```

Then open the folder in VS Code and press F5. Click the CodeCommit icon in the sidebar and sign in.

If you want to install it normally:

```
npm run package
code --install-extension codecommit-toolkit-0.0.1.vsix
```

## Settings

- `codecommit.region`: region to list repos from. Defaults to your profile's region or us-east-1.
- `codecommit.defaultCloneDirectory`: where to clone. If empty it asks every time.
- `codecommit.configureCredentialHelper`: if you're signed in with a profile, sets up `aws codecommit credential-helper` in the clone so pull/push work. Needs the AWS CLI.

## Permissions

Your AWS user/role needs:

- codecommit:ListRepositories
- codecommit:BatchGetRepositories
- codecommit:ListBranches
- codecommit:GitPull (for cloning)
- signin:AuthorizeOAuth2Access and signin:CreateOAuth2Token (only for "Sign in with AWS")

## Notes

- Sign-in happens on AWS's own pages. The extension briefly listens on 127.0.0.1 so AWS can redirect back to it, then stops.
- Tokens are kept in VS Code's secret storage, i.e. your OS keychain.
- If you sign in through the browser (not a profile), pull/push in cloned repos won't work yet without your own credential setup.
- In remote windows (SSH/WSL/containers), organization sign-in uses a device code instead.

## TODO

- List pull requests
- View PR details and diffs
- Create PRs
- Comment, approve, merge
- Pull/push credentials for browser sign-in

## License

MIT
