> **Draft — not in force, awaiting validation by the maintainer.** Nothing below applies yet. This text is not
> linked from the app or the README until it is validated. `[TO FILL: …]` marks a fact the maintainer adds;
> `[TO CONFIRM]` marks a point to check (with a lawyer where it says so) before this note is published.

# Privacy note — the hosted Reelbook service

Last updated: 1 December 2026.

This note covers the **hosted service**: the backend the maintainer runs for people who do not set up their own,
and the server that turns your video links into sheets. If you use Reelbook with your own Supabase project, your
data is in your project and this note does not apply to it.

## Who runs it

NoMaDev SA (the « maintainer ») runs the hosted service and decides what is done with its data.
Contact: contact@reelbook.si.

## Who handles your data

| Who | Where | What for |
|---|---|---|
| The maintainer's **Reelbook server** (a virtual server rented from Hostinger) | France | Downloads the public video of a link you add, takes the frames and the words spoken in it, and publishes the sheet to your account. |
| **Supabase** (the backend) | Ireland (European Union) | Keeps your account and everything you add (below). |
| **Anthropic** (the maker of Claude) | `[TO CONFIRM: country of processing, contracting entity]` | Reads the frames and the text of a video and writes the sheet. Only what a sheet needs is sent (below). |
| **GitHub Pages** | `[TO CONFIRM]` | Serves the app itself; may keep its own access logs. |
| **Cloudflare Turnstile** | `[TO CONFIRM]` | Checks that a sign-up is made by a person, not a robot. |

Supabase, Hostinger and Anthropic act for the maintainer, as processors: they handle your data only to run the
service. `[TO CONFIRM: the processing agreement in place with each, and the safeguard for any transfer outside
Switzerland and the EU (Anthropic, Cloudflare, GitHub).]`

## What is stored in your account

- **Your account**: your email address and your password (stored hashed by Supabase Auth, never readable). A code
  sent to that address confirms it at sign-up and when you reset your password.
- **What you add**: the video links you add, your sheets (text and layout), the photos taken from the videos, your
  sessions, your notebooks, your notes, your practice log (the days you mark « Done today », with what you write
  there), and the sheets and sessions you send to or receive from a training partner.
- **What the server made for you**: each sheet keeps the video's link, its author's name and the date it was posted
  (see « Videos and their authors »).
- **Technical logs** kept by Supabase to run and protect the service (for example the IP address and time of a
  sign-in), for a limited time set by Supabase.

On your phone or computer the app keeps a copy of what you opened (browser storage) so that it works offline; that
copy never leaves your device.

## How a video becomes a sheet on the server

1. You add a link. The server takes it from the queue of your account.
2. **Download.** The server downloads the video, as anyone could watch it: without an account, without your
   login, without any cookie. It never asks for, and never holds, your Instagram, TikTok, YouTube or Facebook
   sign-in. A private video, or one that needs a sign-in, is not made.
3. **Frames and words.** On the server, the video is cut into still frames, and the speech is turned into text
   by a program that runs on the server itself (no third party hears the audio). The **video file is deleted as
   soon as the frames and the audio are taken out of it**, and the **audio as soon as it is turned into text**,
   whether the rest succeeds or fails.
4. **The sheet.** The server sends Anthropic what the sheet needs, and nothing about you beyond it:
   - still frames of the video;
   - the video's link, platform, title, author's name, posting date and caption;
   - the text of what is said in the video;
   - the names of your notebooks and of their groups (so that the sheet lands in the right place);
   - when you ask for a « Redo », the note you wrote and the sheet as it is published.

   When a sheet joins a technique notebook, the server may also send the text of that notebook's sheets and its
   glossary words, to underline the terms of the glossary.

   Your email address, your notes and your practice log are never sent.
5. **Publish and clean up.** The sheet and the photos it keeps are published to your account. The server then
   deletes the frames and its working folder; a video that fails is cleaned up the same way. What a run cut short
   left behind is deleted when the server starts again.

Anthropic's use of what it receives: `[TO CONFIRM: under the commercial terms of Anthropic's API, inputs and
outputs are not used to train models; how long Anthropic keeps them, and for what (for example abuse
monitoring).]`

## What the server keeps about each video

To follow its costs and to keep within its budget, the server writes one line per video it works on: the request's
id (which ties it to your account), the video's link and platform, the date, the outcome (made, or why not), the
video's length, and what the analysis cost. A record of the same kind is kept in the backend for each account (how
many videos, what they cost). These records never hold your email address, your sheets' text or your notes.

The maintainer reads them only as totals and per account (average cost per video, number of videos per account),
to set the limits and to plan the service. Alerts the maintainer receives about the server carry numbers only,
never a link or an address.

How long: `[TO CONFIRM: retention of the server's journal and of the cost records, for example 12 months, and
whether they are deleted or made anonymous when the account is deleted.]`

## Limits and costs

Turning a video into a sheet costs the maintainer money (the server and Anthropic). During the beta it is free for
you `[TO CONFIRM]`, within these limits:

- **10 videos a month** per account, counted when a sheet is published. A video that fails, a video that is too
  long, a YouTube video made on your own computer and a copy a partner sends you are never counted. The first
  « Redo » of a sheet is free; each following one counts as a video.
- **Videos up to 3 minutes.** A longer one is refused before it is downloaded, and is not counted.
- A link added once the 10 are used is kept and waits for the next month.
- The existing limits stay: 10 links added a day, 300 sheets and 200 MB of photos per account.
- The service has a monthly budget: when it is used up, links wait for the next month. Nothing is lost.

YouTube videos are not made by the server: they wait for your own computer, if you set one up.

Reelbook is open source. On your own computer, with your own Claude subscription, these limits do not apply (next
section).

## On your own computer

You can still make your sheets on your own computer, with Claude Code and your own Claude account: this is how
YouTube videos are made, and how you avoid the limits above. Then the video is downloaded and cut on your computer,
what Claude reads goes to Anthropic under **your own** account and its terms, and only the finished sheet is
published to the hosted backend. The maintainer's server is not involved.

## Videos and their authors

- **Public videos only.** The server only downloads what anyone can watch without signing in.
- **Credit.** Every sheet names the video's author, the date it was posted and a link to the original video.
- **Personal use.** A sheet is private to your account: it is not published on the web. You can send a copy to a
  training partner who has an account; it stays private to them.
- **Removal on request.** If you made a video and want the sheets made from it removed, write to
  contact@reelbook.si with its link. `[TO CONFIRM: delay, and whether removal covers the sheets of every
  account; legal review of the use of public videos before any paid offer.]`

## Feedback

The app has a « Send feedback » form: you write a text and may add a screenshot. It is kept in the backend with your
account and the date, so that the maintainer can read it and answer you. The maintainer copies each one into the
tool where they keep their task list (`[TO CONFIRM: Notion]`), with Claude's help, to sort and follow it. Avoid putting
other people's personal details in a screenshot.

How long: `[TO CONFIRM: retention of feedback, for example until it is dealt with plus 12 months.]`

The older ways stay: « Ask for a feature » and « Report a problem » in Settings, by email or as a public GitHub
issue (a GitHub issue is public: do not put personal details in it).

## Why

Only to run Reelbook for you: show your sheets on your devices, turn your links into sheets, keep the service
working and safe (including the per-account limits), and follow its costs.

No sale, no advertising, no tracking, no analytics, no profiling. Your data is never shared with other users:
every row and every file is tied to your account, apart from the copies you choose to send to a partner.

## Where

Your account and your sheets are in a Supabase project hosted in Ireland (European Union). The server that makes the
sheets is in France. Anthropic processes what it receives in `[TO CONFIRM]`. The maintainer administers the
database and the server and could technically read them; they only look at stored data to run the service, answer
your request, or when the law requires it.

## How long

| What | How long |
|---|---|
| The video file and its audio | Deleted on the server as soon as the frames and the text are taken out, success or failure. |
| The frames and the server's working folder | Deleted as soon as the sheet is published or the video fails. |
| Your account, your sheets, their photos and everything you add | As long as your account exists. |
| The server's journal and the cost records | `[TO CONFIRM]` |
| Feedback | `[TO CONFIRM]` |
| Supabase's technical logs | Expire on their own, on Supabase's schedule. |
| What Anthropic receives | `[TO CONFIRM]` (see above) |

When you ask for your account to be deleted (contact@reelbook.si), your account and everything listed under
« What you add » are deleted within 28 days.

## Waiting list

When every seat of the beta is taken, you can leave your first name and your email (and the language of the
page) on the waiting list, with your consent. The entry also keeps the code of the link that brought you (for
example `story`, `text` or `app`, or the link of a session someone shared), and, if you came from a session a friend
shared with you, that session. They are used for two things only: the maintainer writes to you, by hand, when a
seat is free, and the shared session opens once you sign up; the link code says which link brought the entry. No
newsletter, never shared. Your entry, link code included, is deleted when you sign up with that email, or as soon
as you ask (contact@reelbook.si). Only the maintainer can read the list.

## Your data, your copy

Sheets you made on your own computer also stay in folders there (`work/`). `rb.py` (the command line that
publishes them) works against any Supabase backend, so you can move to your own project at any time: create it,
run `supabase/schema.sql`, and republish. On request, the maintainer sends you a copy of everything stored for your
account, sheets made by the server included.

## Your rights

Under the Swiss Federal Act on Data Protection (nLPD/revFADP) and, where it applies, the EU General Data Protection
Regulation (GDPR), you can ask to see your data, correct it, delete it, receive a copy of it, or object to how it
is used. Write to contact@reelbook.si; you get an answer within 30 days. You can also complain to the Swiss
Federal Data Protection and Information Commissioner (FDPIC) or to the data protection authority of your EU country.
`[TO CONFIRM: the legal basis of each use (contract, legitimate interest, consent) and whether the GDPR applies,
with a lawyer.]`

## Changes

If this note changes in a way that matters, existing accounts are told before it applies.
