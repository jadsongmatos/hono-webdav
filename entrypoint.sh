#!/bin/sh
if [ -f /garage-config/credentials ]; then
  . /garage-config/credentials
  export S3_ACCESS_KEY S3_SECRET_KEY
fi
exec node src/index.js
