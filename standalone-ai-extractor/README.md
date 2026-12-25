# Statistics Lover — Standalone Local AI Extractor

This is an independent Windows 11 companion application. It runs PaddleOCR-VL locally and is not connected to Vercel, Supabase, or any remote extraction API.

## Windows 11 requirement: WSL2

The official PaddleOCR documentation currently directs Windows users to WSL or Docker for this model. This project uses WSL2 + Ubuntu, which also supports the official x64 CPU inference path. The app itself runs on your laptop; PDFs are not uploaded to a cloud AI service.

Official guide: https://www.paddleocr.ai/latest/en/version3.x/pipeline_usage/PaddleOCR-VL.html

## 1. Install WSL2

Open PowerShell as Administrator:

    wsl --install -d Ubuntu

Restart Windows if prompted. Open Ubuntu from the Start menu and create your Linux username/password.

Check WSL version from PowerShell:

    wsl --list --verbose

Ubuntu should show VERSION 2.

## 2. Get this folder into Ubuntu

Recommended: clone the Statistics Lover repository inside Ubuntu (not under /mnt/c, for better Linux file performance):

    sudo apt-get update
    sudo apt-get install -y git
    git clone -b feature/exam-platform-expansion https://github.com/ashukla1707-beep/statistics-lover.git
    cd statistics-lover/standalone-ai-extractor

## 3. Install the local runtime

    chmod +x setup-wsl.sh run-wsl.sh
    ./setup-wsl.sh

This installs the CPU PaddlePaddle runtime and PaddleOCR document parser in an isolated Python virtual environment. Model weights download from the official Paddle model host the first time the model is run. Keep internet available for the initial package/model downloads.

## 4. Run the app

    ./run-wsl.sh

Open the local Streamlit URL printed in the Ubuntu terminal, normally http://127.0.0.1:8501.

## 5. Run an extraction

1. Upload an examination PDF or image.
2. Keep CPU selected for the first smoke test.
3. Click "Extract with local AI".
4. Review the Markdown output.
5. Download Markdown and structured JSON.

Results are saved locally under this folder's outputs directory. Do not commit exam PDFs or outputs to Git.

## Hardware and expectations

- Official PaddleOCR-VL docs support x64 CPU inference through the PaddlePaddle backend.
- CPU inference can be slow, particularly on long PDFs. RAM and disk capacity matter; this app does not promise acceptable speed on every laptop.
- GPU mode requires a compatible NVIDIA GPU, driver/CUDA stack and matching PaddlePaddle GPU package. Do not select GPU until separately configured.
- The app uses the full PaddleOCR-VL pipeline (layout analysis + visual-language recognition), not just the standalone 0.9B component.
- The model is not guaranteed to parse every exam question correctly. Verify equations, option boundaries, diagrams and question numbering.
- Model files and Python packages are free/open-source subject to their respective licences; downloading them uses internet bandwidth and local disk space.

## Privacy and networking

The Streamlit UI binds to 127.0.0.1 only. Uploaded documents are written to a temporary local directory for inference and are not sent to a remote AI service. The model downloads weights from the official model host on first run. Output artifacts remain in outputs/.

## Current milestone

Standalone local inference UI and documented WSL2 setup. It is not yet integrated with Statistics Lover. Integration should happen only after this app successfully processes the user's actual exam PDFs and the results are reviewed.
