ARG NEXUSLOOM_BASE_IMAGE=nexusloom:staging
FROM ${NEXUSLOOM_BASE_IMAGE}

USER root
RUN mkdir -p /app/output /app/bus_data && chown -R app:app /app/output /app/bus_data
USER app:app
