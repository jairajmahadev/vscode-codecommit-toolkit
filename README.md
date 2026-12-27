<img src="resources/icon.png" alt="CodeCommit Toolkit icon" width="80">

# CodeCommit Toolkit

VS Code extension for AWS CodeCommit. Right now you can sign in to AWS, browse your repos and branches, and clone.

## Features

- Sign in with AWS: opens the normal AWS sign-in page in your browser, same as `aws login`. You don't need the AWS CLI for this.
- Sign in with your organization (IAM Identity Center): enter your start URL, sign in, then pick an account and role.
- Use an AWS profile from ~/.aws/config or ~/.aws/credentials.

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
- `codecommit.pullRequests.repositories`: which repos the Pull Requests view looks at. `openAndStarred` (default) is repos cloned in the current window plus starred ones, `all` is every repo in the region (slow if you have a lot).
- `codecommit.configureCredentialHelper`: if you're signed in with a profile, sets up `aws codecommit credential-helper` in the clone so pull/push work. Needs the AWS CLI.

## Permissions

Your AWS user/role needs:

- codecommit:ListRepositories
- codecommit:BatchGetRepositories
- codecommit:ListBranches
- codecommit:GitPull (for cloning)
- codecommit:CreatePullRequest, GetBranch, GetMergeConflicts, BatchGetCommits, GetDifferences and GetBlob (for creating pull requests)
- codecommit:ListPullRequests, GetPullRequest, GetPullRequestApprovalStates, EvaluatePullRequestApprovalRules, UpdatePullRequestApprovalState, GetCommentsForPullRequest and DescribePullRequestEvents (for the Pull Requests view, the pull request page and approving)
- codecommit:GetBlobDifferences (optional, for the +/- line counts in a pull request's changed files)
- sts:GetCallerIdentity (to work out which pull requests are yours). Every identity has this.
- signin:AuthorizeOAuth2Access and signin:CreateOAuth2Token (only for "Sign in with AWS")

## License

MIT
