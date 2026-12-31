# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The golden app image. One image, three processes (web, migrate, heartbeat): the design runs the
# same image with a different command per service, as a Procfile app would be deployed.
FROM python:3.13-slim

# The commit the image is built from. The build passes it; /healthz serves it (G8, G10).
ARG GIT_COMMIT=unknown
ENV GIT_COMMIT=${GIT_COMMIT} \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=8080

WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app/ app/

RUN useradd --uid 10001 --no-create-home golden
USER 10001

EXPOSE 8080
CMD ["python", "-m", "app.web"]
