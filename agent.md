Rule and disqualification risks
Two mistakes end the entry outright: code committed before kickoff, or a secret committed to the repo. Everything else on this list only costs score.
Risk
What the rule says
What you do
Code before kickoff
Code committed before kickoff disqualifies the entry
Create the repo after Fri 27 Nov, 9:00 p.m. Qatar time. Before then, keep notes outside the repo. Don't run npm init or add a scaffold early.
Reusing old projects
Projects built before the event can't be submitted. Skills carry over.
Write fresh code. Don't copy FieldTrace files. Libraries (Vercel AI SDK, zod, Octokit) are allowed.
Committed secrets
Disqualifies the entry
Add .gitignore with .env in the first commit. Add .env.example with empty values. Turn on GitHub push protection. Run a secret scan before every push.
Scraping publisher sites
"Scrapers that break platform terms" won't score well
Read notices through Crossref and Europe PMC first. Use Keenable fetch for a single notice page as a fallback. Never bulk-crawl publisher sites. See Data-source risks.
Messaging real people
No unsolicited messages to real people
The agent never emails authors or publishers. Review tasks go only to your own sandbox repo.
Judge credentials
Never ask judges for their own credentials
Ship a replay mode that runs with no keys (see Engineering).
Setup time
A stranger runs it from the README in under 15 minutes
Time it yourself on a clean machine or in a fresh Codespace before submitting.
Explaining the agent
At least one member must explain how it works and answer judges' written questions
You write AGENT.md yourself, in your own words, after the code works. Practise the questions in this doc.
Stack disclosure
Name the model and stack in AGENT.md
List the model name, SDK versions and every external API.
Registration
Every team member registers individually
Confirm your registration email before kickoff.
Licence
Public repo with an OSI-approved licence at submission
Add an MIT LICENSE in the first commit.
Demo access
Demo is 3 minutes or less and viewable without an account
Upload it as an unlisted YouTube video. Check the link in a private window.
Late submission
Latest submission before code freeze is judged
Submit a working version Sunday night. Resubmit before Mon 30 Nov, 9:00 p.m. Qatar time.
Source: Agentware 2026 brief.