# Run it on your own server with Docker

For a VPS (Hetzner, DigitalOcean and so on) or a computer of your own. It's the same calendar as on Cloudflare. The database (SQLite) and the image store are built in, so there is nothing else to install.

**You need:** a Linux server with [Docker](https://docs.docker.com/engine/install/) (Compose 2.23.1 or newer), and a domain whose DNS points at the server.

It runs on [workerd](https://github.com/cloudflare/workerd), Cloudflare's open-source server. Cloudflare still marks its database, file storage and timer as experimental, so each version of the calendar is tied to one tested version of it. Keep backups.

## Set it up

```bash
mkdir calendar && cd calendar
curl -fsSLO https://raw.githubusercontent.com/OpenSourceCalendar/opensourcecalendar/main/docker/compose.yml
curl -fsSL -o .env https://raw.githubusercontent.com/OpenSourceCalendar/opensourcecalendar/main/docker/.env.example
chmod 600 .env
```

1. Open `.env` and fill in `DOMAIN`, `OWNER_PASSWORD`, `MANAGE_SECRET` and `SESSION_SECRET`. Each line says what to type.
2. Start it: `docker compose up -d`
3. Open `https://<your-domain>/admin`, sign in with your password, and follow **Set up your calendar**.

**Already have a web server on this machine?** Empty `COMPOSE_PROFILES` in `.env`, and have your web server pass the domain to `127.0.0.1:8787`. It must set `X-Forwarded-For` and `X-Forwarded-Proto`, and pass the `Host` on. For nginx:

```nginx
location / {
  proxy_pass http://127.0.0.1:8787;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
}
```

## On your phone

Open `/admin` on your phone, sign in and tap **Get the app** to put the calendar on your home screen. It needs the `https` address: without it, Android doesn't offer to install the app.

## Email

Make a [Resend](https://resend.com) account, verify your domain there, then set `RESEND_API_KEY` and `EMAIL_FROM` in `.env` and run `docker compose up -d` again. Without them the calendar works but sends no email.

## Update

Make a backup first, then:

```bash
docker compose pull
docker compose up -d
```

The database is brought up to date at the first visit.

## Back up and restore

Bookings, customers and images are in the `data` volume. The calendar is off for a few seconds while it's copied:

```bash
docker compose stop app
docker run --rm -v open-source-calendar_data:/data:ro -v "$PWD":/backup alpine tar czf /backup/calendar-backup.tar.gz -C /data .
docker compose start app
```

Keep a copy of the file, and of `.env`, somewhere other than this server. To put a backup back (this replaces what is there now):

```bash
docker compose stop app
docker run --rm -v open-source-calendar_data:/data -v "$PWD":/backup alpine sh -c 'find /data -mindepth 1 -delete && tar xzf /backup/calendar-backup.tar.gz -C /data'
docker compose start app
```

## Build it yourself

```bash
git clone https://github.com/OpenSourceCalendar/opensourcecalendar.git && cd opensourcecalendar
docker build -f docker/Dockerfile -t ghcr.io/opensourcecalendar/opensourcecalendar:latest .
```
