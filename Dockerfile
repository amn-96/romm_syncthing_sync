FROM python:3.13-slim

WORKDIR /app

# Install dependencies
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy application code
COPY src/ ./src/
RUN rm -rf ./src/experimental
COPY romm_sync.py VERSION platform_mapping.yaml ./

# Create data directories
RUN mkdir -p /data/sync /data/cache /data/backup

EXPOSE 8080

# Health check
HEALTHCHECK --interval=60s --timeout=10s --start-period=30s --retries=3 \
    CMD python -c "import http.client, os; c = http.client.HTTPConnection('127.0.0.1', int(os.getenv('WEBUI_PORT', '8080')), timeout=5); c.request('GET', '/api'); exit(c.getresponse().status >= 500)"

# Default command
CMD ["python", "romm_sync.py"]
