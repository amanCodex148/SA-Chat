# SA Chat Branch Governance & Protection Policy

## Branch Model

- **`main`**: Protected release baseline. Only receives fast-forward or squash/merge commits from reviewed Pull Requests that pass all required CI and security checks.
- **`feat/*`**: Feature development branches (e.g., `feat/liquid-glass-ui`).
- **`fix/*`**: Targeted bug-fix branches.
- **`release/*`**: Release stabilization and pre-deployment preparation branches.

## Required GitHub Branch Protection Rules for `main`

Configure the following rules in GitHub repository settings (`Settings -> Branches -> Branch protection rules -> main`):

1. **Require a pull request before merging** (at least 1 approving review; dismiss stale approvals when new commits are pushed).
2. **Require status checks to pass before merging**:
   - `Frontend Tests, Typecheck & Build`
   - `Backend Pytest, PostgreSQL & Redis Integration`
   - `Docker Compose Validation & Image Builds`
   - `Gitleaks Secret Scan`
   - `Dependency Vulnerability Audit`
3. **Require branches to be up to date before merging**.
4. **Do not allow bypassing the above settings**.
5. **Block force pushes** (disabled for everyone).
6. **Block branch deletions** (disabled for everyone).
