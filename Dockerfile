FROM node:24-alpine

RUN mkdir -p /opt/pulldasher
WORKDIR /opt/pulldasher

# Install dependencies
COPY . /opt/pulldasher
RUN npm install --unsafe-perm
# Debug logging is opt-in (docker run -e DEBUG=pulldasher:*): it is verbose and
# logs request URLs.

EXPOSE 8080
CMD ["bin/pulldasher"]
