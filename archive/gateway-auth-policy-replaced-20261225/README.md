# Archived: gateway-auth-policy (replaced 2026-12-25)

This came in with pull request #16. It let a mini app request past the gateway token
when the Telegram header was merely present.

`src/http-auth.js`, from pull request #18, replaces it: the header must carry a real,
fresh Telegram signature. Nothing imports the files in this folder.
