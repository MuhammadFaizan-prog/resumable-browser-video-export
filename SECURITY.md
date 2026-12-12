# Data and failure boundaries

The SDK stores checkpoint bytes and metadata on the same browser origin. The SDK has no built-in upload or telemetry. Your host renderer and its callbacks control their own I/O. Browser-origin storage is not a backup, may be evicted, and is not a privacy boundary against code running on that origin. Do not use customer-identifying values as project IDs or include them in diagnostics.

The inspector returns aggregate counts, not media, storage paths, asset fingerprints or identities. Keep any bug report to the SDK version, browser/OS, reproduction with synthetic footage, and non-sensitive error categories. Never request customer media or credentials by default. Report security vulnerabilities privately rather than in a public issue.

## Private disclosure

Use GitHub's [private vulnerability report form](https://github.com/MuhammadFaizan-prog/resumable-browser-video-export/security/advisories/new). GitHub sign-in is required. If the form is unavailable, do not post details publicly; request a private reporting channel without including the vulnerability. Do not post vulnerability details in public issues. Include the SDK version, browser and OS, affected entry point, and impact. Use synthetic examples and omit secrets, customer media, personal paths, and unredacted logs.
