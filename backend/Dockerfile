FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
WORKDIR /app
RUN groupadd --gid 10001 sachat \
    && useradd --uid 10001 --gid 10001 --shell /usr/sbin/nologin --create-home sachat
COPY requirements.lock .
RUN pip install --no-cache-dir -r requirements.lock
COPY app ./app
COPY migrations ./migrations
COPY alembic.ini .
COPY entrypoint.sh /app/entrypoint.sh
RUN mkdir -p /app/var/uploads \
    && chmod 0755 /app/entrypoint.sh \
    && chown -R 10001:10001 /app
EXPOSE 8000
ENTRYPOINT ["/app/entrypoint.sh"]
