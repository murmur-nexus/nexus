# Proving the research preset

Test cards that check the research preset on a throwaway board, without touching your own:

```
nexus transit prove research
```

They cover the normal path, rejections, failures and cards that must wait, and start no model. With
`--live`, four more cards test whether the Edit stage's judge catches planted mistakes; those use a
model.
