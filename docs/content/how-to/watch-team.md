# How to watch and steer a team

A team (a Murmur formation) runs several capsules on one task. nexus shows each member's state,
lets you watch one member's work as it happens, and lets you send a member a message when it needs
one. See [Teams](../concepts/teams.md) for the terms.

You need a team running on this machine. [Launch a formation](https://docs.murmur.nexus/how-to/launch-formation/)
in the Murmur docs starts one without `--task`, so it keeps running.

---

## Step 1 — open the team

```bash
nexus --resume
```

The Teams section lists the teams running on this machine. Press Enter on one to open its members.
With the `frm_` id from `mur ps`, open it directly:

```bash
nexus --formation frm_01a1100295f47ea3b227ddf4612759f3
```

Each member's row says what it is doing: `● working`, `● waiting for input`, `● idle`,
`● not answering` or `ended`. The lead is marked `(lead)`.

## Step 2 — watch a member

Move to a running member with Up/Down or Tab, and press `w`. The session view shows what the
member's door still holds of its recent work, then everything live, with the messages the member is
sent above its replies. Nothing you type is sent.

Tab moves the watch to the team's next running member. Ctrl+C goes back to the member list; it
never cancels the member's task.

## Step 3 — steer it

While watching, press `s`, then `y`. The question before `y` says what the member will see:

| The member | Your message |
|---|---|
| Keeps its conversation (`lifecycle.conversation: threaded`) | Joins the conversation of the task it is working on, or of its last task |
| Any other | Starts from nothing, so say everything it needs |

Then type the message and press Enter. It is shown as queued until the member starts on it, then
above the member's reply. With `mur` 0.18.0 and earlier it goes into the transcript at once.

A member held by a [safety check](../concepts/sessions.md#safety-checks) shows it in the
transcript, with its screenshot. Press `s`, then `y`, and the safety check panel opens: `y` allows
the action and `n` refuses it.

## Step 4 — stop the team

On the member list, press `x`, then `y`. nexus runs `mur stop <frm_id>` and shows what it said.

---

## Summary

| Feature | How it works |
|---|---|
| Open | `nexus --resume`, Teams section, or `nexus --formation <frm_id>` |
| Watch | `w` on a running member. Sends nothing |
| Next member | Tab, while only watching |
| Steer | `s`, then `y`, then your message |
| Back | Ctrl+C. The member keeps working |
| Stop | `x`, then `y`, on the member list |
