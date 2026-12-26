# Orin Telegram assistant

The bot accepts plain text in the configured owner's private chat. It uses the existing Sign in with ChatGPT connection and sends recent local conversation context with each request. The default model is `gpt-6.2-sol`. Use `/models` for the current connection's model list.

- `/new` starts a fresh conversation and carries forward the current model.
- `/model <slug>` validates a selection against live model discovery. `/status` shows connection health, model, queue depth and recent interrupted requests. `/help` lists all commands.
- `/orin-status` shows host uptime, RAM, CPU load, mounted local disk usage, interface addresses, default routes, and service status. Type it in the private chat or use `/orin_status`. Telegram command menus support the underscore spelling. [Telegram Bot API](https://core.telegram.org/bots/api#botcommand)
- ChatGPT sharing-limit errors link to [ChatGPT Usage settings](https://chatgpt.com/settings/usage).
- `/stop` cancels an active generation as soon as the poller receives the command. Queued work runs in submission order. The current reply's delivery can finish before the next prompt begins. Up to eight requests can wait, with one additional overflow notice. Resend requests skipped during overflow.
- Long replies stream a preview in the first Telegram message. On completion, the bot reconciles that preview against the final SDK result and sends the remaining text in separate messages. A cancellation replaces an editable preview with a stop notice.

The conversation database is `agent/data/conversation.sqlite`, with mode `0600` under the existing private data directory. **Conversation history and queued prompts are sensitive plaintext.** Keep credentials out of Telegram messages. The authentication store uses the existing encryption adapter. Conversation history is retained for 365 days, with expiry enforced on startup and hourly while polling succeeds. Context includes up to 12 recent completed turns bounded to 24,000 UTF-16 code units including the latest prompt. The app has no ChatGPT history synchronization.

The SQLite inbox acknowledges each Telegram update after recording its state. Pending jobs resume after restart and running jobs are marked interrupted. Deduplication records last two days. An interruption between a Telegram send and a database commit may leave a visible reply without a saved turn. Ambiguous network failures on sends are left for the owner to retry. Telegram holds unconfirmed updates for up to 24 hours. [Telegram Bot API](https://core.telegram.org/bots/api#getupdates)

## Local verification

Run the following from the repository root.

```sh
node --test --experimental-test-isolation=none agent/test/*.test.mjs
```

Tests use temporary databases and fake transports and providers. The SDK lockfile patch reproduces the local lockfile byte for byte. The standalone Compose file validates and the agent's data-directory lock rejects a second local process. The production image built successfully on the Orin, including a check that Node 22.24.0 can initialize SQLite and import the compiled SDK.

The image checks out OpenAI's devkit at commit `0a36fefeb913055c8c7a1a29b63d82b96b2e841a` and applies [the existing lockfile changes](deploy/siwc-lockfile.patch). The patch comes from the installed checkout and uses npm registry URLs. The image installs the local workspace and builds its SDK, then copies the compiled SDK and production dependencies. The ignore file restricts the Docker build context to application sources and the SDK patch.

## Deployment after owner approval

Run on the Orin in an authorized host session. The agent uses its own Compose project with no inbound ports. The systemd unit orders startup after Docker and the existing key service and supervises the foreground Compose process. Deployment assumes Docker Compose, a private `agent/data/` directory writable by UID 1000, and a provisioned `orin-agent-key.service` that supplies the read-only key at `/run/orin-agent/key`. Create `agent/.env` from [the example](.env.example) if you are setting up a new instance, then fill in your Telegram bot token and numeric Telegram user ID. Use the manual sign-in steps below to create auth state if needed.

From the repository root, build the image and install the unit with the checkout's agent directory as its working directory.

```sh
cd agent
sudo docker compose build agent
sed "s|^WorkingDirectory=.*|WorkingDirectory=$PWD|" deploy/orin-agent.service \
  | sudo tee /etc/systemd/system/orin-agent.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable --now orin-agent.service
sudo systemctl status orin-agent.service
sudo docker compose ps
sudo docker compose logs --tail=50 agent
```

Check that a private prompt gets a streamed reply, a follow-up uses local history, and `/new`, `/models`, `/model`, `/status` and `/stop` behave as documented. Verify an unauthorized account receives no reply. After sending a prompt, restart the agent with `sudo systemctl restart orin-agent.service` and check that its history persists. With separate owner approval, reboot the host and repeat the service, conversation, Home Assistant and SSH checks. Verify SDK refresh when naturally due. Container health measures successful Telegram polls. Use `/status` to check ChatGPT authorization.

### Host status collector

`/orin-status` reads a snapshot refreshed about once a minute by a host systemd timer. The collector runs as the same unprivileged UID/GID 1000 as the agent and writes to a private directory under `/run/orin-agent-status`, which the agent mounts read-only. Snapshots older than three minutes are reported as stale. Replies contain private host addresses and are sent only to the configured Telegram owner's private chat.

From `agent/`, install the collector and timer. On an existing deployment, rebuild the agent image first with `sudo docker compose build agent` as above.

```sh
sudo install -D -m 0644 deploy/orin-agent-status.py /usr/local/libexec/orin-agent-status.py
sudo install -m 0644 deploy/orin-agent-status.service deploy/orin-agent-status.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start orin-agent-status.service
sudo systemctl enable --now orin-agent-status.timer
sudo systemctl restart orin-agent.service
sudo systemctl list-timers orin-agent-status.timer
```

Send `/orin-status` and check the timestamp and service states. The collector reports systemd status for the agent, key service, Docker, SSH, NetworkManager, and Tailscale. It checks Home Assistant by making an HTTP request to its local endpoint on port 8123. To monitor more services, add fixed entries to `SYSTEMD_UNITS` or `HTTP_SERVICES` in [the collector](deploy/orin-agent-status.py) and reinstall it. To disable collection, run `sudo systemctl disable --now orin-agent-status.timer`.

For this first deployment, rollback stops and disables the agent service while preserving its data. Run from the repository root.

```sh
sudo systemctl disable --now orin-agent.service
cd agent
sudo docker compose down
```

## Manual ChatGPT sign-in

Stop the agent service if it is running. On the laptop, replace `user@orin-host` with your SSH login and open the tunnel.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:18765:127.0.0.1:18765 user@orin-host
```

Run the login command from the repository root in an authorized Orin shell with Docker access.

```sh
cd agent
docker run --rm -it --network host --user "$(id -u):$(id -g)" \
  -v "$PWD:/app" -v /run/orin-agent/key:/run/secrets/agent-key:ro \
  -w /app node:22-bookworm node src/login.mjs
```

Open the printed URL locally and enable subscription sharing. Keep the login terminal private. After sign-in, start the agent service and check `/status` from Telegram.
