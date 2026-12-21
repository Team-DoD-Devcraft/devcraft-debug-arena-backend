# Contributing to DevCraft Debug Arena Backend

1. Branch from `main` for each feature, fix, or governance update.
2. Run verification locally before requesting review:
   ```sh
   npm run typecheck
   npm run lint
   npm test
   npm run build
   ```
3. Never commit `.env` files, MongoDB credentials, or signing keys.
4. Keep at least one independent human approval (including a designated CODEOWNER) before merging.
