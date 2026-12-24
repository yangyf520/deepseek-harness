---
kind: upgrade-guide
description: "Private replies now require the Feishu user scope im:message:readonly in addition to the existing search, p2p, send, and reaction scopes."
---

# Private-reply message read scope

English | [中文](guide.zh.md)

## Change

Private-message replies require the signed-in Feishu user to grant `im:message:readonly` together with `search:message`, `im:message.p2p_msg:get_as_user`, `im:message.send_as_user`, and `im:message.reactions:read`. Feishu user-identity APIs that return private-message content reject a grant that lacks `im:message:readonly`. An existing reply grant without that scope stops reading private messages until the owner authorizes again.

## Migration

1. Confirm the Feishu app already has the user-identity permission `im:message:readonly` enabled.
2. Open personal settings, choose private replies, and authorize again so the new grant includes `im:message:readonly`.
3. Confirm the settings page no longer reports a missing required permission, and that a later private message can produce an approval card.
