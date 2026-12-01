# Release Tester Settings

## Environments

| Name | Base URL | Allowed Hosts | Run Kind On Deploy |
| :--- | :--- | :--- | :--- |
| dev | https://dev.shop.example.com | dev.shop.example.com | deploy |

## Production Hosts

- shop.example.com
- www.shop.example.com

## Version Check

| Environment | Service | Method | Location | Timeout | Interval |
| :--- | :--- | :--- | :--- | :--- | :--- |
| dev | web | endpoint | /version | 10m | 15s |

## Production Release

- Tag Pattern: v*
- Production Branch: main
